import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { startServer } from '../server/index.js'
import siteWorker from '../server/worker.js'
import { createRoomLimiter } from '../server/room-limits.js'
import { CONTROLLER_GRACE, canStartPlayback, disconnectPlaybackPeer, joinRoom, newRoom, presence, releaseSeat,
  updatePeerVisibility, skipWait, stagePlayback, updatePlayerReadiness, waitForPeer } from '../server/room-state.js'
import { checkPlaybackMessage } from '../server/room-commands.js'
import { roomHeaders, watchConnection } from './room-client.js'

async function dropDemo(host, queued = false) {
  await host.locator('#room-menu-toggle').click()
  await host.locator('#choose-video').click()
  await host.locator('#media-url').drop({ files: 'public/demo.webm' })
  await host.locator(queued ? '#file-queue' : '#file-open').click()
}

async function setup(t, options = {}) {
  const app = await startServer({ port: 0, ...options })
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const host = await context.newPage()
  watchConnection(host)
  await host.goto(app.origin)
  const create = async () => {
    await host.locator('#create-room').click()
    await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  }
  const endpoint = () => app.origin + '/api/rooms/' + new URL(host.url()).pathname.split('/')[2]
  const request = (action, data = {}, headers = roomHeaders(host, app.origin)) =>
    host.request.post(endpoint() + '/' + action, { data, headers })
  const invite = async () => host.url() + '#invite=' + (await (await request('invite')).json()).token
  return { browser, context, host, create, request, invite, origin: app.origin }
}

test('Закрытая комната предлагает вернуться на главную или создать новую', async t => {
  const { host, create, request, invite, origin } = await setup(t)
  await create()
  const link = await invite()
  assert.ok((await request('close')).ok())
  for (const [width, height] of [[1440, 760], [390, 844]]) {
    await host.setViewportSize({ width, height })
    await host.goto(link)
    await host.getByRole('heading', { name: 'Комната закрыта' }).waitFor({ timeout: 5000 })
    assert.equal(new URL(host.url()).hash, '')
    assert.equal(await host.locator('.site-header').count(), 0)
    assert.ok(await host.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.NRAVE_SNAPSHOTS) {
      await host.waitForTimeout(600)
      await host.screenshot({ path: `.cache/ended-${width}.png` })
    }
    if (width === 1440) {
      await host.getByRole('link', { name: 'На главную', exact: true }).click()
      await host.waitForURL(origin + '/')
    } else {
      await host.getByRole('button', { name: 'Создать комнату' }).click()
      await host.waitForSelector('#connection[data-state="connected"]', { state: 'attached', timeout: 6000 })
      assert.notEqual(new URL(host.url()).pathname, new URL(link).pathname)
    }
  }
})

test('Сохранённая очередь переносится только при продолжении просмотра', { timeout: 45_000 }, async (t) => {
  const { host, browser, create, invite, origin } = await setup(t)
  const url = 'https://media.example/movie.mp4?access=private-demo'
  await host.evaluate((url) => {
    localStorage.setItem('nrave-saved-queue', JSON.stringify([{ title: 'Личная запись', url, position: 8 }]))
    localStorage.setItem('nrave-watch-bookmark', JSON.stringify({ kind: 'link', title: 'Фильм', url: 'https://media.example/other.mp4', position: 20 }))
  }, url)
  const payloads = []
  host.on('request', (req) => { if (req.url() === origin + '/api/rooms') payloads.push(req.postDataJSON()) })
  await host.reload()
  await host.locator('#resume-room').waitFor()
  assert.equal(await host.locator('#saved-queue, #restore-queue').count(), 0)
  assert.ok(!(await host.locator('body').innerText()).includes(url))
  await create()
  const guest = await browser.newPage()
  const first = Promise.withResolvers()
  guest.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
    const message = JSON.parse(payload.toString())
    if (message.type === 'resumed') first.resolve(message.queue.items)
  }))
  await guest.goto(await invite())
  assert.deepEqual(await first.promise, [])
  assert.deepEqual(payloads, [{}])
  await host.goto(origin)
  await host.route('https://media.example/**', (route) => route.abort())
  await host.locator('#resume-room').click()
  await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  assert.ok(payloads[1].resume)
  assert.deepEqual(payloads[1].queue, [{ title: 'Личная запись', url, position: 8 }])
  await host.locator('#room-menu-toggle').click()
  await host.locator('#choose-video').click()
  await host.locator('#queue-count').waitFor({ state: 'visible' })
  assert.equal(await host.locator('#queue-count').textContent(), '1')
})

test('Ведущий может отозвать право гостя менять видео во время проверки ссылки', { timeout: 35_000 }, async (t) => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { host, browser, create, invite, origin } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => {
      started.resolve()
      await finish.promise
      return Response.json({ items: [{ id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
        contentDetails: { duration: 'PT1M' }, snippet: { title: 'Test', liveBroadcastContent: 'none' } }] })
    },
  })
  await create()
  const guest = await browser.newPage()
  watchConnection(guest)
  await guest.goto(await invite())
  await guest.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  const request = (action, data) => guest.request.post(origin + '/api/rooms/' + host.url().split('/').at(-1) + '/' + action,
    { data, headers: roomHeaders(guest, origin) })
  const url = 'https://media.example/film.mp4'
  assert.equal((await request('source', { url })).status(), 403)
  assert.equal((await request('video-access', { role: 'guest', allowed: true })).status(), 403)
  await host.click('#room-menu-toggle')
  await host.click('#show-participants')
  await host.getByText('Могут менять видео', { exact: true }).waitFor()
  assert.ok(await host.locator('#participants-media').isHidden())
  assert.equal(await host.locator('#transfer-control').count(), 0)
  await host.check('.video-access')
  await guest.waitForFunction(() => document.querySelector('#media-submit').title === 'Открыть видео')
  assert.equal((await request('queue', { action: 'add', url })).status(), 200)
  assert.equal((await request('queue', { action: 'remove' })).status(), 403)
  assert.equal((await request('source', { url })).status(), 200)
  const pending = request('source', { url: 'https://youtu.be/M7lc1UVf-VE' })
  try {
    await started.promise
    await host.uncheck('.video-access')
    await guest.waitForFunction(() => document.querySelector('#media-submit').title === 'Отправить ведущему')
  } finally { finish.resolve() }
  assert.equal((await pending).status(), 403)
  assert.equal((await request('queue', { action: 'add', url })).status(), 403)
})

test('Новая вкладка забирает команды ведущего, включая запросы в процессе выполнения', { timeout: 45_000 }, async (t) => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { host, context, create, origin, request } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => {
      started.resolve()
      await finish.promise
      return Response.json({ items: [{ id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
        contentDetails: { duration: 'PT1M' }, snippet: { title: 'Test', liveBroadcastContent: 'none' } }] })
    },
  })
  await create()
  const previous = roomHeaders(host, origin)
  const pending = request('source', { url: 'https://youtu.be/M7lc1UVf-VE' })
  await started.promise
  const next = await context.newPage()
  watchConnection(next)
  try {
    await host.locator('#room-menu-toggle').click()
    await host.click('#show-participants')
    await host.locator('#close-room').click()
    await host.locator('#close-room-dialog').waitFor()
    await next.goto(host.url())
    await next.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
    await host.locator('#connection[data-state="replaced"]').waitFor({ state: 'attached' })
  } finally { finish.resolve() }
  assert.equal((await pending).status(), 409)
  assert.ok(await host.locator('#close-room-dialog').isHidden())
  assert.ok(await host.locator('#close-room').isDisabled())
  assert.ok(await host.locator('#choose-video').isDisabled())
  for (const action of ['join', 'source', 'invite', 'release', 'queue', 'suggestion', 'uploads', 'close']) {
    assert.equal((await request(action, {}, previous)).status(), 409, action)
  }
  assert.equal((await request('close', {}, { Origin: origin })).status(), 409)
  assert.equal((await request('invite', {}, roomHeaders(next, origin))).status(), 200)
  await host.getByRole('button', { name: 'Смотреть здесь' }).click()
  await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  assert.notEqual(roomHeaders(host, origin)['X-Nrave-Connection'], previous['X-Nrave-Connection'])
  assert.equal((await request('close')).status(), 200)
})

test('Если связь оборвалась до смены вкладки, автоматический вход не забирает управление', { timeout: 35_000 }, async (t) => {
  const { host, context, create, origin, request } = await setup(t)
  await create()
  await host.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    window.dispatchEvent(new Event('offline'))
  })
  await host.locator('#connection[data-state="reconnecting"]').waitFor({ state: 'attached' })
  const next = await context.newPage()
  watchConnection(next)
  await next.goto(host.url())
  await next.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await host.evaluate(() => {
    delete navigator.onLine
    window.dispatchEvent(new Event('online'))
  })
  await host.locator('#connection[data-state="replaced"]').waitFor({ state: 'attached' })
  assert.equal((await request('invite', {}, roomHeaders(next, origin))).status(), 200)
})

test('Запоздалое разрешение на вход не вытесняет новую вкладку при открытии сокета', { timeout: 30_000 }, async (t) => {
  const { host, context, create } = await setup(t)
  await create()
  const approved = Promise.withResolvers()
  const release = Promise.withResolvers()
  await host.route('**/join', async (route) => {
    const response = await route.fetch()
    approved.resolve(response.status())
    await release.promise
    await route.fulfill({ response })
  }, { times: 1 })
  await host.evaluate(() => window.dispatchEvent(new Event('offline')))
  assert.equal(await approved.promise, 200)
  const next = await context.newPage()
  await next.goto(host.url())
  await next.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  release.resolve()
  await host.locator('#connection[data-state="replaced"]').waitFor({ state: 'attached', timeout: 6000 })
  assert.equal(await next.locator('#connection').getAttribute('data-state'), 'connected')
  await host.getByRole('button', { name: 'Смотреть здесь' }).click()
  await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await next.locator('#connection[data-state="replaced"]').waitFor({ state: 'attached' })
})

test('Предложенная ссылка до одобрения доступна только ведущему, включая повторный вход', { timeout: 35_000 }, async (t) => {
  const { host, browser, create, origin, request, invite } = await setup(t)
  await create()
  const link = await invite()
  const sender = await browser.newPage()
  watchConnection(sender)
  const observer = await browser.newPage()
  const received = []
  observer.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => received.push(JSON.parse(payload.toString()))))
  for (const page of [sender, observer]) {
    await page.goto(link)
    await page.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  }
  const url = 'https://media.example/first.webm?access=proposal-only'
  const endpoint = origin + '/api/rooms/' + new URL(host.url()).pathname.split('/')[2]
  const submit = () => sender.request.post(endpoint + '/suggestion', { data: { url }, headers: roomHeaders(sender, origin) })
  assert.equal((await submit()).status(), 200)
  await host.waitForFunction(() => !document.getElementById('source-suggestion').hidden)
  await observer.reload()
  await observer.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  assert.equal((await request('suggestion', { url })).status(), 200)
  await host.waitForFunction(() => document.getElementById('source-suggestion').hidden)
  assert.ok(received.filter(({ type }) => type === 'resumed').length >= 2)
  assert.ok(!JSON.stringify(received).includes('proposal-only'))
  assert.equal((await submit()).status(), 200)
  assert.equal((await request('queue', { action: 'add', url })).status(), 200)
  await observer.waitForFunction(() => document.querySelector('#queue-items')?.children.length === 1)
  assert.ok(received.some((message) => message.type === 'video-queue' && message.queue.items[0]?.media.url === url))
  assert.ok(!received.some((message) => message.suggestion?.url))
})

test('Освобождение места отменяет старую ссылку и сохраняет авторство', { timeout: 45_000 }, async (t) => {
  const { host, browser, create, invite, request, origin } = await setup(t)
  const released = Promise.withResolvers()
  let holdUpdate = false
  await host.routeWebSocket(/\/socket$/, (client) => {
    const server = client.connectToServer()
    server.onMessage((data) => {
      const message = JSON.parse(data)
      if (holdUpdate && message.type === 'presence' && message.members.length === 1) {
        released.resolve(() => client.send(data))
      } else client.send(data)
    })
  })
  await create()
  const guest = await browser.newPage()
  const link = await invite()
  await guest.goto(origin)
  await guest.evaluate(() => localStorage.setItem('nrave-nickname', 'Первый автор'))
  await guest.goto(link)
  await guest.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await guest.locator('#chat-input').fill('Старое сообщение')
  await guest.locator('#chat-input').press('Enter')
  await host.getByText('Старое сообщение', { exact: true }).waitFor()
  assert.equal((await request('release', { role: 'guest' })).status(), 409)
  await guest.goto(origin)
  await host.click('#room-menu-toggle')
  await host.click('#show-participants')
  const dialog = host.locator('#participants')
  await dialog.getByRole('button', { name: 'Освободить место' }).click()
  holdUpdate = true
  await dialog.getByRole('button', { name: 'Подтвердить' }).click()
  const notice = dialog.getByText('Место освобождено.', { exact: false })
  await notice.waitFor()
  const deliver = await released.promise
  holdUpdate = false
  deliver()
  await host.waitForFunction(() => document.querySelectorAll('#participant-list li').length === 1)
  assert.ok(await notice.isVisible(), 'Запоздалое обновление списка сохраняет подтверждение')
  await host.keyboard.press('Escape')
  await guest.goto(link)
  await guest.locator('#room-error').waitFor()
  const next = await browser.newPage()
  await next.goto(await invite())
  await next.getByText('Старое сообщение', { exact: true }).waitFor()
  assert.equal(await next.locator('.message-author').first().textContent(), 'Первый автор')
  assert.equal(await next.locator('#member-count').textContent(), '2 / 2')
})

test('Ошибки YouTube различают запрет встраивания и временный сбой без сдвига видео', { timeout: 20000 }, async t => {
  const { host, create, request } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => Response.json({ items: [{
      id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
      contentDetails: { duration: 'PT1M' }, snippet: { title: 'Test', liveBroadcastContent: 'none' },
    }] }),
  })
  await host.context().route('https://www.youtube.com/**', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
  await host.addInitScript(() => {
    window.YT = { Player: function (_, { events }) {
      window.failVideo = data => events.onError({ data })
      return { destroy() {} }
    } }
  })
  await create()
  assert.ok((await request('source', { url: 'https://youtu.be/M7lc1UVf-VE' })).ok())
  await host.locator('#allow-youtube').click()
  await host.waitForFunction(() => Boolean(window.failVideo))
  const source = host.locator('#player-source')
  const retry = host.locator('#player-action')
  for (const [width, height, code] of [[1280, 720, 101], [390, 844, 150]]) {
    await host.setViewportSize({ width, height })
    await host.waitForFunction(mobile => document.querySelector('#room-screen').hasAttribute('data-mobile-layout') === mobile, width < 500)
    const stage = host.locator('#player-stage')
    const frame = await stage.boundingBox()
    await host.evaluate(data => window.failVideo(data), code)
    await source.waitFor()
    assert.equal(await source.getAttribute('href'), 'https://www.youtube.com/watch?v=M7lc1UVf-VE')
    assert.equal(await source.getAttribute('target'), '_blank')
    assert.equal(await retry.isVisible(), false)
    assert.deepEqual(await stage.boundingBox(), frame)
    const roomUrl = host.url()
    const [popup] = await Promise.all([host.waitForEvent('popup'), source.click()])
    await popup.waitForURL('https://www.youtube.com/watch?v=M7lc1UVf-VE')
    await popup.close()
    assert.equal(host.url(), roomUrl)
    await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
    await host.evaluate(() => window.failVideo(5))
    await retry.waitFor()
    assert.equal(await source.isVisible(), false)
    assert.equal(await retry.textContent(), 'Повторить загрузку')
  }
})

test('Локальный YouTube на ПК оставляет края плееру и синхронизирует клик в центре', { timeout: 30000 }, async t => {
  const { host, browser, create, request, invite } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => Response.json({ items: [{
      id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
      contentDetails: { duration: 'PT22M24S' }, snippet: { title: 'Test', liveBroadcastContent: 'none' },
    }] }),
  })
  const guest = await browser.newPage()
  for (const page of [host, guest]) {
    await page.route('https://www.youtube.com/**', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
    await page.addInitScript(() => {
      localStorage.setItem('nrave-youtube-consent', '1')
      window.YT = { Player: function (frame, { events }) {
        let state = 2, offset = 0, started = 0
        const position = () => offset + (state === 1 ? (performance.now() - started) / 1000 : 0)
        function change(next) {
          offset = position()
          started = performance.now()
          state = next
          events.onStateChange({ data: state })
        }
        const target = {
          getPlayerState: () => state, getCurrentTime: position, getDuration: () => 1344,
          getVideoUrl: () => 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
          // The iframe replies asynchronously, including when sync requests a restart.
          playVideo: () => queueMicrotask(() => change(1)), pauseVideo: () => queueMicrotask(() => change(2)),
          seekTo(time) { offset = time; started = performance.now() },
          isMuted: () => false, unMute() {}, mute() {}, destroy() {},
        }
        window.testPlayer = { ...target, end: () => change(0), events }
        queueMicrotask(() => events.onReady({ target }))
        return target
      } }
    })
  }
  await create()
  await guest.goto(await invite())
  await guest.waitForSelector('#connection[data-state="connected"]', { state: 'attached' })
  assert.ok((await request('source', { url: 'https://youtu.be/M7lc1UVf-VE' })).ok())
  const both = state => Promise.all([host, guest].map(page =>
    page.waitForFunction(expected => window.testPlayer?.getPlayerState() === expected, state, { timeout: 5000 })))
  await both(2)
  const surface = host.locator('.youtube-click-surface')
  assert.equal(await surface.isVisible(), false)
  await host.evaluate(() => window.testPlayer.playVideo())
  await both(1)
  await surface.waitFor()
  for (const width of [1280, 1600]) {
    await host.setViewportSize({ width, height: 720 })
    assert.deepEqual(await surface.boundingBox(), { x: 0, y: 50, width, height: 590 })
    assert.deepEqual(await host.evaluate(() => [10, 49, 50, 639, 640, 719].map(y =>
      document.elementFromPoint(500, y).tagName)), ['IFRAME', 'IFRAME', 'BUTTON', 'BUTTON', 'IFRAME', 'IFRAME'])
  }
  await host.hover('.chat-launcher')
  await host.locator('#chat-input').fill('Черновик')
  await host.mouse.move(500, 300)
  await both(1)
  await host.mouse.click(500, 300)
  await both(2)
  await host.mouse.click(500, 300)
  await both(1)
  await host.locator('.frame-fit').click()
  assert.equal(await host.locator('#room-screen').getAttribute('data-video-fit'), 'contain')
  assert.deepEqual(await surface.boundingBox(), { x: 0, y: 50, width: 1600, height: 590 })
  const middleTarget = () => host.evaluate(() => document.elementFromPoint(500, 300).tagName)
  for (const steps of [16, 1]) {
    await host.mouse.move(1552, 24)
    await host.mouse.move(500, 300, { steps })
    assert.equal(await middleTarget(), 'BUTTON')
    await host.mouse.click(1552, 24)
    await host.mouse.move(500, 300, { steps })
    assert.equal(await middleTarget(), 'IFRAME')
    if (steps === 16) {
      await host.evaluate(() => window.testPlayer.events.onPlaybackQualityChange())
    } else {
      await host.mouse.down()
      await host.evaluate(() => window.testPlayer.events.onPlaybackRateChange())
      await host.mouse.up()
      assert.equal(await middleTarget(), 'IFRAME')
      await host.evaluate(() => window.testPlayer.events.onPlaybackRateChange())
    }
    assert.equal(await middleTarget(), 'BUTTON')
    await host.hover('.chat-launcher')
    await host.mouse.move(500, 300)
    assert.equal(await middleTarget(), 'BUTTON')
  }
  await host.keyboard.down('Shift')
  await host.mouse.move(500, 300)
  await host.keyboard.up('Shift')
  await host.waitForFunction(() => document.elementFromPoint(500, 300).tagName === 'IFRAME')
  await host.evaluate(() => window.testPlayer.events.onPlaybackQualityChange())
  assert.equal(await middleTarget(), 'IFRAME')
  await host.hover('.chat-launcher')
  await host.mouse.move(500, 300)
  await host.waitForFunction(() => document.elementFromPoint(500, 300).tagName === 'BUTTON')
  await host.setViewportSize({ width: 390, height: 844 })
  await surface.waitFor({ state: 'hidden' })
  await host.setViewportSize({ width: 1280, height: 720 })
  await surface.waitFor()
  assert.equal(await host.evaluate(() => {
    window.testPlayer.end()
    return document.elementFromPoint(500, 300).tagName
  }), 'IFRAME')
})

test('YouTube передаёт перемотку во время загрузки и следующую перемотку на паузе', { timeout: 20000 }, async t => {
  const { host, browser, create, request, invite } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => Response.json({ items: [{
      id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
      contentDetails: { duration: 'PT22M24S' }, snippet: { title: 'Test', liveBroadcastContent: 'none' },
    }] }),
  })
  const guest = await browser.newPage()
  for (const page of [host, guest]) {
    await page.route('https://www.youtube.com/**', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
    await page.addInitScript(() => {
      localStorage.setItem('nrave-youtube-consent', '1')
      window.YT = { Player: function (_, { events }) {
        let position = 0, state = 2
        window.seeks = []
        window.scrub = (time, code) => {
          position = time
          state = code
          events.onStateChange({ data: code })
        }
        const target = {
          getPlayerState: () => state, getCurrentTime: () => position, getDuration: () => 1344,
          seekTo(time) { position = time; window.seeks.push(time) },
          isMuted: () => false, unMute() {}, mute() {}, pauseVideo() {}, destroy() {},
        }
        queueMicrotask(() => events.onReady({ target }))
        return target
      } }
    })
  }
  await create()
  await guest.goto(await invite())
  await guest.waitForSelector('#connection[data-state="connected"]', { state: 'attached' })
  assert.ok((await request('source', { url: 'https://youtu.be/M7lc1UVf-VE' })).ok())
  for (const page of [host, guest]) await page.waitForFunction(() => Boolean(window.scrub))
  await host.evaluate(() => window.scrub(120, 3))
  await guest.waitForFunction(() => window.seeks.includes(120), null, { timeout: 3000 })
  await host.evaluate(() => window.scrub(180, 2))
  await guest.waitForFunction(() => window.seeks.at(-1) === 180, null, { timeout: 3000 })
  assert.deepEqual(await host.evaluate(() => window.seeks), [])
})

test('YouTube и VK Видео запускаются со звуком и учитывают ручное отключение при смене площадки', { timeout: 25000 }, async t => {
  const { host, create, request } = await setup(t, {
    youtubeApiKey: 'test-only', youtubeRequest: async () => Response.json({ items: [{
      id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
      contentDetails: { duration: 'PT1M' }, snippet: { title: 'Test', liveBroadcastContent: 'none' },
    }] }),
    videoTitleRequest: async () => Response.json({ response: { title: 'Test' } }),
  })
  await host.route(/^https:\/\/(www\.youtube\.com|vkvideo\.ru)\//, route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
  await host.addInitScript(() => {
    localStorage.setItem('nrave-youtube-consent', '1')
    window.volumeCommands = []
    function mock(provider) {
      let muted = true
      const set = value => { muted = value; window.volumeCommands.push([provider, value]) }
      const api = { mute: () => set(true), unMute: () => set(false), unmute: () => set(false),
        isMuted: () => muted, getPlayerState: () => 2, getState: () => 'paused',
        getDuration: () => 60, getCurrentTime: () => 0, destroy() {}, seek() {}, seekTo() {},
        pause() {}, pauseVideo() {}, cueVideoById() {},
        on(name, handler) { if (name === 'inited') queueMicrotask(handler) },
      }
      window.testPlayer = api
      return api
    }
    window.YT = { Player: function (_, { events }) {
      const target = mock('youtube')
      queueMicrotask(() => events.onReady({ target }))
      return target
    } }
    window.VK = { VideoPlayer: () => mock('vk') }
  })
  await create()
  const change = async (provider, muted) => {
    const url = provider === 'youtube' ? 'https://youtu.be/M7lc1UVf-VE' : 'https://vkvideo.ru/video-10_20'
    await host.evaluate(() => { window.volumeCommands = [] })
    assert.ok((await request('source', { url })).ok())
    await host.waitForFunction(() => window.volumeCommands.length > 0, null, { timeout: 4500 })
    assert.deepEqual(await host.evaluate(() => window.volumeCommands[0]), [provider, muted])
    assert.ok(!(await host.locator('#player-stage iframe').getAttribute('src')).includes('cc_load_policy=1'))
  }
  await change('youtube', false)
  await change('vk', false)
  await host.evaluate(() => window.testPlayer.mute())
  await host.waitForTimeout(450)
  await change('youtube', true)
  await host.evaluate(() => window.testPlayer.unMute())
  await host.waitForTimeout(450)
  await change('vk', false)
})

test('Звук включён, блокировка гостя не меняет выбор ведущего и снимается одной кнопкой', { timeout: 30000 }, async t => {
  const { host, browser, create, invite } = await setup(t)
  await create()
  await dropDemo(host)
  await host.waitForFunction(() => document.querySelector('#media-title')?.textContent === 'demo.webm'
    && document.querySelector('#room-video')?.readyState >= 3)
  const video = host.locator('#room-video')
  assert.equal(await video.evaluate(v => v.muted), false)
  await video.evaluate(v => { void v.play() })
  await host.waitForFunction(() => document.querySelector('#room-video').currentTime > 0.5)
  const guest = await browser.newPage()
  await guest.addInitScript(() => {
    document.addEventListener('loadedmetadata', e => {
      if (e.target instanceof HTMLVideoElement) e.target.addTextTrack('subtitles', 'Test').mode = 'showing'
    }, true)
    let activated = false
    document.addEventListener('click', () => { activated = true }, { once: true })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      if (!this.muted && !activated) {
        return Promise.reject(new DOMException('Blocked', 'NotAllowedError'))
      }
      return play.call(this)
    }
  })
  await guest.goto(await invite())
  const sound = guest.getByRole('button', { name: 'Включить звук' })
  await sound.waitFor({ timeout: 9000 })
  assert.ok(await guest.locator('#room-video').evaluate(v => v.muted && !v.paused))
  assert.equal(await video.evaluate(v => v.muted), false)
  if (process.env.NRAVE_SNAPSHOTS) await guest.screenshot({ path: '.cache/audio-button.png' })
  const guestVideo = guest.locator('#room-video')
  assert.equal(await guestVideo.evaluate(v => v.textTracks[0].mode), 'disabled')
  await guestVideo.evaluate(v => { v.textTracks[0].mode = 'showing' })
  await sound.click()
  assert.equal(await guestVideo.evaluate(v => v.textTracks[0].mode), 'showing')
  await sound.waitFor({ state: 'hidden' })
  await guest.waitForFunction(() => {
    const v = document.querySelector('#room-video')
    return !v.muted && !v.paused
  })
  await video.evaluate(v => { v.muted = true })
  assert.equal(await guest.locator('#room-video').evaluate(v => v.muted), false)
})

test('Запуск файла ждёт общего старта, а ответ на паузу не сбрасывает начатую перемотку', { timeout: 45_000 }, async (t) => {
  const { host, browser, create, invite } = await setup(t)
  await create()
  const guest = await browser.newPage()
  await guest.goto(await invite())
  await guest.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await dropDemo(host)
  await host.waitForFunction(() => document.querySelector('#media-title')?.textContent === 'demo.webm'
    && document.querySelector('#room-video')?.readyState >= 3 && document.querySelector('#peer-status')?.dataset.state === 'ready')
  const video = host.locator('#room-video')
  const waiting = await video.evaluate((v) => new Promise((resolve) => {
    v.addEventListener('play', () => resolve(v.paused), { once: true })
    v.play().catch(() => resolve(false))
  }))
  assert.ok(waiting, 'Плеер не показывает первые кадры дважды')
  await guest.waitForFunction(() => document.querySelector('#room-video')?.currentTime > 0.5)

  // Model a browser waiting for a byte range while the acknowledgement of pause arrives.
  await video.evaluate(async (v) => {
    const paused = new Promise((resolve) => v.addEventListener('pause', resolve, { once: true }))
    v.pause()
    await paused
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
    Object.defineProperties(v, {
      seeking: { configurable: true, get: () => true },
      currentTime: { configurable: true, get: () => 25, set: (value) => { v.overwritten = value } },
    })
    v.dispatchEvent(new Event('seeking'))
    v.finishSeek = () => {
      delete v.seeking
      delete v.currentTime
      time.set.call(v, 25)
      return v.overwritten
    }
  })
  await guest.waitForFunction(() => document.querySelector('#room-video')?.paused)
  assert.equal(await video.evaluate((v) => v.finishSeek()), undefined)
  await guest.waitForFunction(() => {
    const v = document.querySelector('#room-video')
    return v?.paused && !v.seeking && Math.abs(v.currentTime - 25) < 0.1
  })
})

test('Сворачивание ведущего и обрыв связи в фоне не останавливают гостя', { timeout: 40_000 }, async (t) => {
  const { host, browser, create, invite } = await setup(t)
  await create()
  const guest = await browser.newPage()
  const offline = Promise.withResolvers()
  guest.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
    const message = JSON.parse(payload.toString())
    if (message.type === 'presence' && !message.host.online) offline.resolve()
  }))
  await guest.goto(await invite())
  await guest.waitForFunction(() => document.querySelector('#room-video')?.readyState >= 3)
  const hostVideo = host.locator('#room-video')
  const guestVideo = guest.locator('#room-video')
  await hostVideo.evaluate((video) => video.play().catch(() => {}))
  await guest.waitForFunction(() => document.querySelector('#room-video').currentTime > 1)
  // Deliver the browser's local pause just before the tab becomes hidden.
  await hostVideo.evaluate((video) => new Promise((resolve) => {
    video.addEventListener('pause', () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
      resolve()
    }, { once: true })
    video.pause()
  }))
  await guest.waitForFunction(() => document.querySelector('#peer-status').title === 'Вкладка собеседника в фоне')
  await guest.waitForFunction(() => document.querySelector('#room-video').currentTime > 2, null, { timeout: 4000 })
  await host.evaluate(() => window.dispatchEvent(new Event('offline')))
  await offline.promise
  const start = await guestVideo.evaluate((video) => video.currentTime)
  await guest.waitForFunction((end) => document.querySelector('#room-video').currentTime > end,
    start + CONTROLLER_GRACE / 1000 + 1, { timeout: CONTROLLER_GRACE + 5000 })
  await host.evaluate(() => {
    delete document.hidden
    delete document.visibilityState
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await host.waitForFunction((at) => {
    const video = document.querySelector('#room-video')
    return !video.paused && video.currentTime > at
  }, start + CONTROLLER_GRACE / 1000, { timeout: 6000 })
  const times = await Promise.all([hostVideo, guestVideo].map((v) => v.evaluate((video) => video.currentTime)))
  assert.ok(Math.abs(times[0] - times[1]) < 1)
  await hostVideo.evaluate((video) => {
    video.pause()
    video.currentTime = 25
  })
  await guest.waitForFunction(() => {
    const video = document.querySelector('#room-video')
    return video.paused && !video.seeking && Math.abs(video.currentTime - 25) < 0.1
  }, null, { timeout: 4000 })
})

test('Свёрнутый управляющий не замораживает RUTUBE и не передаёт паузу в комнату', () => {
  const room = newRoom('room', 'host', 0)
  room.media = { provider: 'rutube', duration: 60 }
  room.peers = { host: { ready: true }, guest: { ready: true } }
  stagePlayback(room, 'play', 0, 0, 0, 100)
  assert.equal(room.pending[0].advancing, false)
  assert.ok(updatePeerVisibility(room, 'host', true, 500))
  assert.equal(room.pending[0].advancing, true)
  assert.equal(room.pending[0].effectiveAt, 500)
  const message = { type: 'control', action: 'pause', mediaVersion: 0, controlVersion: 0 }
  assert.equal(checkPlaybackMessage(room, 'host', message), 'ignored')
  assert.equal(disconnectPlaybackPeer(room, 'host').pause, false)
  assert.equal(presence(room).members.find(member => member.role === 'host').hidden, true)
  assert.equal(checkPlaybackMessage(room, 'guest', { ...message, type: 'ended' }), 'accepted')
  assert.equal(disconnectPlaybackPeer(room, 'guest').pause, true)
  room.peers = { host: { ready: true }, guest: { ready: true } }
  assert.equal(disconnectPlaybackPeer(room, 'host').pause, true)
})

test('Очередь переключается один раз у двух гостей в отсутствие ведущего и синхронизируется при возврате', { timeout: 45_000 }, async (t) => {
  const { host, browser, create, request, invite, origin } = await setup(t)
  const guests = [await browser.newPage(), await browser.newPage()]
  const pages = [host, ...guests]
  const controls = []
  host.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
    const message = JSON.parse(payload.toString())
    if (message.type === 'control') controls.push(message.action)
  }))
  for (const page of pages) {
    await page.route('https://media.example/**', async (route) => {
      const response = await route.fetch({ url: origin + '/demo.webm' })
      await route.fulfill({ response })
    })
  }
  await create()
  const link = await invite()
  await Promise.all(guests.map((page) => page.goto(link)))
  await Promise.all(pages.map((page) => page.waitForFunction(() =>
    document.querySelector('#member-count')?.textContent === '3 / 3' && document.querySelector('#room-video')?.readyState >= 3)))
  for (const name of ['next', 'last']) {
    assert.equal((await request('queue', { action: 'add', url: 'https://media.example/' + name + '.webm' })).status(), 200)
  }
  const hidden = (value) => host.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, value)
  await host.locator('#room-video').evaluate((video) => { video.currentTime = video.duration - 3 })
  await Promise.all(guests.map((page) => page.waitForFunction(() => document.querySelector('#room-video')?.currentTime > 56)))
  await host.locator('#room-video').evaluate((video) => video.play().catch(() => {}))
  await Promise.all(guests.map((page) => page.waitForFunction(() => !document.querySelector('#room-video').paused)))
  await hidden(true)
  const started = (page) => page.waitForFunction(() => {
    const video = document.querySelector('#room-video')
    return video?.currentSrc.endsWith('/next.webm') && !video.paused && video.currentTime > 1.5
      && document.querySelector('#queue-items')?.children.length === 1
  })
  await Promise.all(guests.map(started))
  assert.equal(await host.locator('#room-video').evaluate((video) => video.paused), true)
  await hidden(false)
  await started(host)
  const positions = await Promise.all(pages.map((page) => page.locator('#room-video').evaluate((video) => video.currentTime)))
  assert.ok(Math.max(...positions) - Math.min(...positions) < 1, 'Возврат на позицию группы')
  assert.deepEqual(controls, ['seek', 'play'])
})

test('Загрузка повторяет отклонённую часть после переподключения той же вкладки', { timeout: 35_000 }, async (t) => {
  const { host, create, origin } = await setup(t)
  await create()
  const first = roomHeaders(host, origin)['X-Nrave-Connection']
  const attempts = []
  const responses = []
  const part = /\/uploads\/[a-f0-9]+\/1$/
  host.on('response', (response) => {
    if (part.test(response.url())) responses.push(response.status())
  })
  await host.route(part, async (route) => {
    attempts.push(await route.request().headerValue('x-nrave-connection'))
    if (attempts.length === 1) {
      const reconnected = host.waitForEvent('websocket')
      await host.evaluate(() => window.dispatchEvent(new Event('offline')))
      await reconnected
      await host.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
      // Obtain the stale request's rejection without streaming a discarded 8 MiB body.
      const response = await route.fetch({ postData: Buffer.alloc(0), headers: { ...route.request().headers(), 'content-length': '0' } })
      return route.fulfill({ response })
    }
    await route.continue()
  })
  await dropDemo(host)
  await host.waitForFunction(() => document.querySelector('#media-title')?.textContent === 'demo.webm'
    && document.querySelector('#room-video')?.readyState >= 3)
  const current = roomHeaders(host, origin)['X-Nrave-Connection']
  assert.notEqual(current, first)
  assert.deepEqual(attempts, [first, current])
  assert.deepEqual(responses, [409, 200])
})

test('Попытки входа и создание комнат ограничены отдельно для каждой сессии', () => {
  const allow = createRoomLimiter()
  for (let i = 0; i < 12; i++) assert.ok(allow('one', 'create', 0))
  assert.equal(allow('one', 'create', 999), false)
  assert.ok(allow('two', 'create', 1000))
  for (let i = 0; i < 60; i++) assert.ok(allow('one', 'join', 1000))
  assert.equal(allow('one', 'join', 1000), false)
  assert.ok(allow('one', 'create', 60000))
})

test('Заполненная комната принимает нового гостя после освобождения места', () => {
  const room = newRoom('test', 'host', 0)
  room.invite = { hash: 'first', expiresAt: 100 }
  for (let i = 1; i <= 7; i++) joinRoom(room, 'user-' + i, 'first', 0)
  room.videoEditors = ['guest-4']
  assert.ok(releaseSeat(room, 'guest-4'))
  assert.deepEqual(room.videoEditors, [])
  assert.equal(room.control.role, 'host')
  assert.equal(joinRoom(room, 'user-4', 'first', 1).status, 403)
  room.invite = { hash: 'new', expiresAt: 100 }
  assert.equal(joinRoom(room, 'other', 'new', 2).role, 'guest-8')
  assert.equal(joinRoom(room, 'extra', 'new', 3).status, 409)
})

test('Управляющий отменяет ожидание после ошибки, не включая видео без команды', () => {
  const room = newRoom('test', 'host', 0)
  room.peers = { host: { ready: true }, guest: { ready: false, issue: 'loading', issueSince: 100 } }
  stagePlayback(room, 'play', 0, 0, 0, 200)
  assert.ok(waitForPeer(room, 'host', 3500, 200))
  updatePlayerReadiness(room.peers.guest, { ready: false, issue: 'error' }, 3700)
  assert.equal(canStartPlayback(room), false)
  const command = { controlVersion: 0, observedRevision: room.pending.at(-1).revision, waitingFor: 'guest' }
  assert.equal(skipWait(room, 'guest', command), false)
  assert.equal(skipWait(room, 'host', { ...command, observedRevision: 0 }), false)
  assert.ok(skipWait(room, 'host', command))
  assert.ok(canStartPlayback(room))
  assert.equal(room.pending.at(-1).playing, false)
})

test('Прежний Worker удаляет просроченные данные по расписанию без создания комнат', async () => {
  const deleted = []
  let cutoff
  const env = {
    DB: { prepare(sql) {
      assert.match(sql, /DELETE FROM rooms WHERE expires_at <= \? RETURNING state/)
      return { bind(time) {
        cutoff = time
        return { all: async () => ({ results: [{ state: '{}' }] }) }
      } }
    } },
    BUCKET: {
      list: async ({ cursor }) => cursor
        ? { objects: [{ key: 'room-video/20/b' }, { key: 'room-video/invalid/x' }] }
        : { objects: [{ key: 'room-video/10/a' }, { key: 'room-video/' + (cutoff + 100) + '/c' }], truncated: true, cursor: 'next' },
      delete: async (keys) => deleted.push(...keys),
    },
  }
  await siteWorker.scheduled({}, env)
  assert.deepEqual(deleted, ['room-video/10/a', 'room-video/20/b'])
})

test('После перезапуска возвращаются очередь, чат и загруженный файл на паузе', { timeout: 50_000 }, async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nrave-restart-'))
  const options = { port: 0, dataDirectory }
  let app = await startServer(options)
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(async () => {
    await browser.close()
    await app.close()
    await rm(dataDirectory, { recursive: true, force: true })
  })
  const host = await browser.newPage()
  const guest = await browser.newPage()
  const pages = [host, guest]
  for (const page of pages) page.setDefaultTimeout(12_000)
  const waitForFile = (page, position) => page.waitForFunction((target) => {
    const video = document.querySelector('#room-video')
    return document.querySelector('#media-title')?.textContent === 'demo.webm'
      && video?.paused && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      && Math.abs(video.currentTime - target) < 0.2
  }, position)
  watchConnection(host)
  await host.goto(app.origin)
  await host.locator('#create-room').click()
  const connected = (page) => page.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await connected(host)
  const path = new URL(host.url()).pathname
  const endpoint = '/api/rooms/' + path.split('/')[2]
  const post = async (action, data = {}) => {
    const result = await host.request.post(app.origin + endpoint + '/' + action, { data, headers: roomHeaders(host, app.origin) })
    assert.ok(result.ok(), String(result.status()))
    return result.json()
  }
  const { token } = await post('invite')
  await guest.goto(host.url() + '#invite=' + token)
  await connected(guest)
  await dropDemo(host)
  await Promise.all(pages.map((page) => waitForFile(page, 0)))
  await post('queue', { action: 'add', url: 'https://media.example/later.webm' })
  await dropDemo(host, true)
  await guest.waitForFunction(() => document.querySelector('#queue-count').textContent === '2')
  await guest.locator('#chat-input').fill('До перезапуска')
  await guest.locator('#chat-send').click()
  await host.getByText('До перезапуска').waitFor()
  await host.locator('#room-video').evaluate((video) => { video.currentTime = 15 })
  // currentTime changes before the browser finishes fetching the new byte range.
  await Promise.all(pages.map((page) => waitForFile(page, 15)))
  await app.close()
  app = await startServer(options)
  for (const page of pages) {
    await page.goto(app.origin + path)
    await connected(page)
    await page.getByText('До перезапуска').waitFor()
    await waitForFile(page, 15)
    assert.equal(await page.locator('#queue-count').textContent(), '2')
    assert.equal(await page.locator('#queue-items strong').last().textContent(), 'demo.webm')
  }
  const closed = await post('close')
  assert.deepEqual(closed.queue.map(item => item.url), ['https://media.example/later.webm'])
  assert.deepEqual(await readdir(join(dataDirectory, 'nrave-rooms-v1')), [])
})
