import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { chromium, devices, webkit } from 'playwright'
import { startServer } from '../server/index.js'
import { parseMediaLink } from '../shared/media-links.js'
import { VIDEO_PLATFORMS } from '../shared/video-platforms.js'

const videos = {
  youtube: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
  vk: 'https://vkvideo.ru/video-220018529_456240340',
  rutube: 'https://rutube.ru/video/134421774559c9feb7960f89f4e01a91/',
}

test('Выбор на площадке возвращает ведущего в комнату и обновляет видео гостя', { timeout: 100_000 }, async (t) => {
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
  let desktop, phone, host
  t.after(async () => {
    const room = host && new URL(host.url()).pathname.match(/^\/r\/([A-Za-z0-9_-]{16})$/)?.[1]
    if (room) await host.request.post(`${app.origin}/api/rooms/${room}/close`, { headers: { Origin: app.origin } }).catch(() => {})
    await Promise.allSettled([desktop?.close(), phone?.close(), app.close?.()])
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
  phone = await webkit.launch()
  host = desktop.pages()[0] ?? await desktop.newPage()
  const guest = await phone.newPage(devices['iPhone 12'])
  const isExtension = (worker) => worker.url().startsWith('chrome-extension://') && worker.url().endsWith('/worker.js')
  const worker = desktop.serviceWorkers().find(isExtension)
    ?? await desktop.waitForEvent('serviceworker', { predicate: isExtension, timeout: 12_000 })

  await host.goto(app.origin)
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  await host.waitForURL(/\/r\/[A-Za-z0-9_-]{16}$/)
  const roomUrl = host.url()
  const roomId = new URL(roomUrl).pathname.split('/').at(-1)
  const endpoint = `${app.origin}/api/rooms/${roomId}`
  const invite = await host.request.post(`${endpoint}/invite`, { headers: { Origin: app.origin } })
  assert.ok(invite.ok())
  await guest.goto(`${roomUrl}#invite=${(await invite.json()).token}`)
  await Promise.all([host, guest].map((page) => page.waitForFunction(() => document.getElementById('member-count')?.textContent === '2 / 2')))
  assert.ok(await host.locator('#media-url').isHidden())

  await guest.getByRole('button', { name: 'Выбрать площадку', exact: true }).click()
  const guestMenu = guest.getByRole('region', { name: 'Видеоплощадки' })
  const menuBox = await guestMenu.boundingBox()
  assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= guest.viewportSize().width)
  assert.ok(await guestMenu.getByLabel('Предложить видео', { exact: true }).isVisible())
  await guestMenu.getByRole('button', { name: 'YouTube', exact: true }).click()
  await guestMenu.getByRole('link', { name: 'Скачать расширение', exact: true }).waitFor()
  await guest.keyboard.press('Escape')
  await guestMenu.waitFor({ state: 'hidden' })

  for (const [provider, { name, home }] of Object.entries(VIDEO_PLATFORMS)) {
    const url = videos[provider]
    const navigation = provider === 'rutube' ? '' : `<script>
      document.querySelector('a').addEventListener('click', (event) => {
        event.preventDefault(); history.pushState(null, '', event.currentTarget.href)
      })
    </script>`
    await desktop.route(home, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: `<a href="${url}">Выбрать ролик</a>${navigation}` }))
    await desktop.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Страница ролика</p>' }))
    await host.getByRole('button', { name: 'Выбрать площадку', exact: true }).click()
    assert.ok(await host.getByRole('region', { name: 'Видеоплощадки' }).getByLabel('Ссылка на видео', { exact: true }).isVisible())
    const [site] = await Promise.all([
      desktop.waitForEvent('page'),
      host.getByRole('region', { name: 'Видеоплощадки' }).getByRole('button', { name, exact: true }).click(),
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
      host.waitForResponse(`${endpoint}/source`),
      site.waitForEvent('close'),
      site.getByRole('link', { name: 'Выбрать ролик', exact: true }).click({ noWaitAfter: true }),
    ])
    assert.ok(selected.ok(), await selected.text())
    assert.equal(parseMediaLink(selected.request().postDataJSON().url).media.id, parseMediaLink(url).media.id)
    await Promise.all([host, guest].map((page) => page.locator(`#player-stage[data-provider="${provider}"]`).waitFor()))
    assert.equal(host.url(), roomUrl)
    assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id), roomTab)
    t.diagnostic(`${name}. Ведущий вернулся в комнату, у гостя появился выбранный источник.`)
  }
})
