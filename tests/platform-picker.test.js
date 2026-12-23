import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { chromium, firefox } from 'playwright'
import { startServer } from '../server/index.js'
import { parseMediaLink } from '../shared/media-links.js'
import { VIDEO_PLATFORMS } from '../shared/video-platforms.js'
import { roomHeaders, watchConnection } from './room-client.js'

const videos = {
  youtube: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
  vk: 'https://vkvideo.ru/video-220018529_456240340',
  rutube: 'https://rutube.ru/video/134421774559c9feb7960f89f4e01a91/',
}

test('Выбор на площадке открывает первый ролик, пополняет очередь и запускает видео после окончания', { timeout: 100_000 }, async (t) => {
  const origin = process.env.NRAVE_TEST_ORIGIN
  if (origin) assert.equal(new URL(origin).origin, 'https://nrave.onrender.com')
  const app = origin ? { origin: new URL(origin).origin } : await startServer({
    port: 0,
    youtubeApiKey: 'test-only',
    youtubeRequest: async () => Response.json({ items: [{
      id: 'M7lc1UVf-VE', status: { embeddable: true, madeForKids: false },
      contentDetails: { duration: 'PT2M' }, snippet: { title: 'YouTube IFrame Player API Demo', liveBroadcastContent: 'none' },
    }] }),
  })
  const cache = fileURLToPath(new URL('../.cache/', import.meta.url))
  await mkdir(cache, { recursive: true })
  const extension = await mkdtemp(join(cache, 'extension-test-'))
  let desktop, guestBrowser, host
  t.after(async () => {
    const room = host && new URL(host.url()).pathname.match(/^\/r\/([A-Za-z0-9_-]{16})$/)?.[1]
    if (room) await host.request.post(`${app.origin}/api/rooms/${room}/close`, { headers: roomHeaders(host, app.origin) }).catch(() => {})
    await Promise.allSettled([desktop?.close(), guestBrowser?.close(), app.close?.()])
    await rm(extension, { recursive: true, force: true })
  })

  const archive = await fetch(`${app.origin}/nrave-extension.zip`)
  assert.equal(archive.headers.get('content-type'), 'application/zip')
  const files = unzipSync(new Uint8Array(await archive.arrayBuffer()))
  const entries = ['manifest.json', 'room.js', 'worker.js', 'shared/media-links.js', 'shared/playback.js', 'shared/video-platforms.js']
  assert.deepEqual(Object.keys(files).sort(), entries.sort())
  await mkdir(join(extension, 'shared'))
  await Promise.all(entries.map((file) => writeFile(join(extension, file), files[file])))

  const executablePath = process.env.NRAVE_CHROMIUM_EXECUTABLE
  desktop = await chromium.launchPersistentContext('', {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    viewport: { width: 1440, height: 900 },
  })
  guestBrowser = await firefox.launch()
  host = desktop.pages()[0] ?? await desktop.newPage()
  const guest = await guestBrowser.newPage({ viewport: { width: 390, height: 844 } })
  const events = []
  for (const [index, page] of [host, guest].entries()) {
    watchConnection(page, (message) => {
      if (['timeline', 'ready', 'prepared'].includes(message.type)) {
        events.push([Date.now(), index, message.type, message.mediaVersion, message.start?.waiting ?? message.startId ?? message.ready])
        if (events.length > 30) events.shift()
      }
    })
  }
  const isExtension = (worker) => worker.url().startsWith('chrome-extension://') && worker.url().endsWith('/worker.js')
  const worker = desktop.serviceWorkers().find(isExtension)
    ?? await desktop.waitForEvent('serviceworker', { predicate: isExtension, timeout: 12_000 })

  await host.goto(app.origin)
  await host.getByRole('button', { name: 'Новая комната', exact: true }).click()
  await host.waitForURL(/\/r\/[A-Za-z0-9_-]{16}$/)
  const roomUrl = host.url()
  const roomId = new URL(roomUrl).pathname.split('/').at(-1)
  const endpoint = `${app.origin}/api/rooms/${roomId}`
  await host.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected')
  const invite = await host.request.post(`${endpoint}/invite`, { headers: roomHeaders(host, app.origin) })
  assert.ok(invite.ok())
  await guest.goto(`${roomUrl}#invite=${(await invite.json()).token}`)
  await Promise.all([host, guest].map((page) => page.waitForFunction(() => document.getElementById('member-count')?.textContent === '2 / 2')))
  assert.ok(await host.locator('#media-url').isHidden())
  assert.equal(await host.locator('#media-toolbar > button').count(), 1)
  assert.ok(await host.locator('#choose-file').isHidden())
  assert.ok(await host.locator('#queue-toggle').isHidden())

  await guest.getByRole('button', { name: 'Видео', exact: true }).click()
  const guestMenu = guest.getByRole('region', { name: 'Видеоплощадки' })
  const menuBox = await guestMenu.boundingBox()
  assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= guest.viewportSize().width)
  assert.ok(await guestMenu.getByLabel('Предложить видео', { exact: true }).isVisible())
  assert.equal(await guestMenu.locator('#choose-file').count(), 0)
  await guestMenu.getByRole('button', { name: 'Очередь видео', exact: true }).click()
  const guestQueue = guestMenu.getByRole('region', { name: 'Очередь', exact: true })
  assert.ok(await guestQueue.isVisible())
  await guest.keyboard.press('Escape')
  assert.ok(await guestMenu.isVisible())
  assert.ok(await guestQueue.isHidden())
  await guestMenu.getByRole('button', { name: 'YouTube', exact: true }).click()
  await guestMenu.getByRole('link', { name: 'Скачать расширение', exact: true }).waitFor()
  await guest.keyboard.press('Escape')
  await guestMenu.waitFor({ state: 'hidden' })

  for (const [provider, { home }] of Object.entries(VIDEO_PLATFORMS)) {
    const url = videos[provider]
    const navigation = provider === 'rutube' ? '' : `<script>
      document.querySelector('a').addEventListener('click', (event) => {
        event.preventDefault(); history.pushState(null, '', event.currentTarget.href)
      })
    </script>`
    await desktop.route(home, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: `<a href="${url}">Выбрать ролик</a>${navigation}` }))
    await desktop.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Страница ролика</p>' }))
  }

  async function chooseOnPlatform(provider, placement) {
    const { name, home } = VIDEO_PLATFORMS[provider]
    const url = videos[provider]
    const picker = host.getByRole('region', { name: 'Видеоплощадки' })
    if (!await picker.isVisible()) await host.getByRole('button', { name: 'Видео', exact: true }).click()
    assert.ok(await picker.getByLabel('Ссылка на видео', { exact: true }).isVisible())
    const [site] = await Promise.all([
      desktop.waitForEvent('page'),
      picker.getByRole('button', { name, exact: true }).click(),
    ])
    await site.waitForURL(home)
    const roomTab = await worker.evaluate(async () => {
      const [selection] = Object.values(await chrome.storage.session.get(null))
      return selection.roomTab
    })

    if (provider === 'youtube') {
      const unrelated = await desktop.newPage()
      await unrelated.goto(url)
      assert.equal(await host.locator('#player-stage').getAttribute('data-provider'), 'demo')
      await unrelated.close()
    }
    const [selected] = await Promise.all([
      host.waitForResponse((response) => response.url() === `${endpoint}/queue`
        && response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'select'),
      site.waitForEvent('close'),
      site.getByRole('link', { name: 'Выбрать ролик', exact: true }).click({ noWaitAfter: true }),
    ])
    assert.ok(selected.ok(), await selected.text())
    assert.equal(parseMediaLink(selected.request().postDataJSON().url).media.id, parseMediaLink(url).media.id)
    assert.equal((await selected.json()).placement, placement)
    assert.equal(host.url(), roomUrl)
    assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id), roomTab)
  }

  async function waitForProvider(provider) {
    await Promise.all([host, guest].map((page) => page.locator(`#player-stage[data-provider="${provider}"]`).waitFor()))
  }

  await chooseOnPlatform('youtube', 'opened')
  await waitForProvider('youtube')
  await chooseOnPlatform('vk', 'queued')
  await waitForProvider('youtube')

  const rutubeId = parseMediaLink(videos.rutube).media.id
  for (const page of [host, guest]) {
    await page.route(`https://rutube.ru/play/embed/${rutubeId}**`, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><body data-playing="false"><script>
        const origin = ${JSON.stringify(app.origin)}
        let videoId = ${JSON.stringify(rutubeId)}
        const duration = 6
        const send = (type, data) => parent.postMessage(JSON.stringify({ type, data }), origin)
        let position = 0, lastPlayed = 0
        let started = false
        let playCount = 0
        let previousCompletionPending = false
        document.body.dataset.videoId = videoId
        function clock() { return position + (lastPlayed ? (performance.now() - lastPlayed) / 1000 : 0) }
        function time() {
          const finished = lastPlayed && clock() >= duration
          const time = Math.min(duration - 0.35, clock())
          document.body.dataset.position = String(time)
          send('player:currentTime', { time, duration, videoId })
          if (finished) {
            position = time
            lastPlayed = 0
            document.body.dataset.playing = 'false'
            // The embed can announce a pause before reporting the end of the same video.
            send('player:changeState', { state: 'pause' })
            setTimeout(() => send('player:changeState', { state: 'completed' }), 80)
          }
        }
        function play() {
          started = true
          lastPlayed = performance.now()
          document.body.dataset.playing = 'true'
          document.body.dataset.playCount = String(++playCount)
          send('player:changeState', { state: 'playing' })
        }
        addEventListener('message', (event) => {
          if (event.source !== parent || event.origin !== origin) return
          const { type, data } = JSON.parse(event.data)
          if (type === 'player:play' && started && !lastPlayed) play()
          else if (type === 'player:changeVideo') {
            // An untagged completion for the previous video can arrive after the new decoder is ready.
            previousCompletionPending = true
            videoId = data.id
            position = 0
            lastPlayed = 0
            playCount = 0
            document.body.dataset.videoId = videoId
            document.body.dataset.playing = 'false'
            send('player:playOptionsLoaded', { videoId, duration })
            send('player:canPlay', { videoId })
            time()
          } else if (type === 'player:pause' && lastPlayed) {
            position = clock()
            lastPlayed = 0
            document.body.dataset.playing = 'false'
            send('player:changeState', { state: 'pause' })
            if (previousCompletionPending) {
              previousCompletionPending = false
              setTimeout(() => send('player:changeState', { state: 'completed' }), 60)
            }
          } else if (type === 'player:setCurrentTime') {
            position = data.time
            if (lastPlayed) lastPlayed = performance.now()
            time()
            send('player:changeState', { state: 'seeked' })
          }
        })
        send('player:ready', { videoId })
        send('player:canPlay', { videoId })
        if (new URL(location.href).searchParams.get('autoplay') === 'true') play()
        time()
        setInterval(() => { if (lastPlayed) time() }, 200)
      </script>`,
    }))
  }
  const direct = await host.request.post(`${endpoint}/source`, { headers: roomHeaders(host, app.origin), data: { demo: true } })
  assert.ok(direct.ok(), await direct.text())
  await waitForProvider('demo')
  const player = host.locator('#room-video')
  await host.waitForFunction(() => document.querySelector('#room-video')?.readyState >= 3)
  await player.evaluate((video) => video.play())
  const playingDemo = (page) => page.waitForFunction(() => {
    const video = document.querySelector('#room-video')
    return video && !video.paused && video.currentTime > 0.1
  }, undefined, { timeout: 8000 }).catch(async (error) => {
    const status = await page.evaluate(() => {
      const video = document.querySelector('#room-video')
      return { paused: video?.paused, position: video?.currentTime, ready: video?.readyState, error: video?.error?.code,
        hidden: document.hidden, notice: document.querySelector('#player-message-text')?.textContent }
    })
    throw new Error(`${page === host ? 'Ведущий' : 'Гость'} ${JSON.stringify(status)}`, { cause: error })
  })
  await Promise.all([host, guest].map(playingDemo))
  await chooseOnPlatform('rutube', 'queued')
  await Promise.all([host, guest].map(playingDemo))
  t.diagnostic('VK Видео попало в очередь при паузе, RUTUBE добавился во время просмотра.')

  await host.getByRole('button', { name: 'Видео', exact: true }).click()
  await host.getByRole('button', { name: 'Очередь видео', exact: true }).click()
  const queue = host.locator('#queue-items')
  assert.deepEqual(await queue.locator('.queue-platform').allTextContents(), ['VK Видео', 'RUTUBE'])
  const remove = queue.locator('.queue-remove').first()
  while (await remove.count()) {
    const count = await queue.locator('li').count()
    await remove.click()
    await queue.getByRole('button', { name: 'Убрать', exact: true }).click()
    await host.waitForFunction((before) => document.querySelector('#queue-items').children.length < before, count)
  }

  await player.evaluate((video) => { video.currentTime = video.duration - 2 })
  await Promise.all([host, guest].map((page) => page.waitForFunction(() => document.querySelector('#room-video')?.ended)))
  const hostStage = host.locator('#player-stage')
  await hostStage.evaluate((stage) => {
    new MutationObserver(() => {
      if (stage.inert) stage.dataset.blockedDuringStart = 'true'
    }).observe(stage, { attributes: true, attributeFilter: ['inert'] })
  })
  await chooseOnPlatform('rutube', 'started')
  await waitForProvider('rutube')
  const nextRutubeId = '9f304dd5eed9f5cf5793da2a6549d267'
  const next = await host.request.post(`${endpoint}/queue`, { headers: roomHeaders(host, app.origin),
    data: { action: 'add', url: `https://rutube.ru/video/${nextRutubeId}/` } })
  assert.ok(next.ok(), await next.text())
  const frames = await Promise.all([host, guest].map(async (page) => (await page.locator('#player-stage iframe').elementHandle()).contentFrame()))
  const waitForSharedPlayback = (frame, id) => frame.waitForFunction((expected) => {
    const { videoId, playing, playCount } = document.body.dataset
    return videoId === expected && playing === 'true' && Number(playCount) >= 2
  }, id, { timeout: 12_000 }).catch(async (cause) => {
    const state = await frame.evaluate(() => ({ ...document.body.dataset })).catch(() => null)
    const notice = await frame.page().locator('#player-message-text').textContent()
    throw new Error(`Плеер RUTUBE ${frame.page() === host ? 'ведущего' : 'гостя'} ${JSON.stringify({ state, notice, events })}`, { cause })
  })
  await Promise.all(frames.map((frame) => waitForSharedPlayback(frame, rutubeId)))
  t.diagnostic('После окончания тестового видео RUTUBE автоматически запустился у ведущего и гостя.')
  await Promise.all(frames.map((frame) => waitForSharedPlayback(frame, nextRutubeId)))
  await Promise.all(frames.map((frame) => frame.waitForFunction((id) =>
    document.body.dataset.videoId === id && Number(document.body.dataset.position) >= 1, nextRutubeId, { timeout: 5000 })))
  assert.equal(await hostStage.getAttribute('data-blocked-during-start'), null)
  t.diagnostic('Следующий ролик RUTUBE запустился у обоих внутри прежнего плеера.')
})
