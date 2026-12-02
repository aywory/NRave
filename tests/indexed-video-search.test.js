import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium, devices, webkit } from 'playwright'
import { startServer } from '../server/index.js'
import { parseMediaLink } from '../shared/media-links.js'

test('Поиск открытых роликов RUTUBE и VK Видео в тестовой комнате', { timeout: 100_000 }, async (t) => {
  const preview = process.env.NRAVE_INDEXED_PREVIEW_ORIGIN && new URL(process.env.NRAVE_INDEXED_PREVIEW_ORIGIN)
  if (preview) {
    assert.ok(preview.protocol === 'https:' && preview.hostname.endsWith('.onrender.com')
      && preview.hostname !== 'nrave.onrender.com', 'Укажите отдельный тестовый адрес Render')
  }
  let catalogueRequests = 0
  const app = preview ? { origin: preview.origin } : await startServer({ port: 0, rutubeSearchRequest: async () => {
    catalogueRequests += 1
    return Response.json({ results: [] })
  } })
  const brave = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const safari = await webkit.launch()
  const host = await brave.newPage()
  const guest = await safari.newPage(devices['iPhone 12'])
  t.after(async () => {
    const id = new URL(host.url()).pathname.match(/^\/r\/([A-Za-z0-9_-]{16})$/)?.[1]
    if (id) await host.request.post(`${app.origin}/api/rooms/${id}/close`, {
      headers: { Origin: app.origin }, data: {},
    }).catch(() => {})
    await Promise.all([brave.close(), safari.close(), app.close?.()])
  })
  await host.goto(app.origin)
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  await host.waitForURL(/\/r\/[A-Za-z0-9_-]{16}$/)
  const path = new URL(host.url()).pathname
  const invite = await host.request.post(`${app.origin}/api/rooms/${path.split('/')[2]}/invite`, {
    headers: { Origin: app.origin }, data: {},
  })
  assert.ok(invite.ok())
  const { token } = await invite.json()
  await guest.goto(`${app.origin}${path}#invite=${token}`)
  await Promise.all([host, guest].map((page) => page.waitForFunction(() =>
    document.querySelector('#member-count')?.textContent === '2 / 2')))

  async function showPicker(page, provider) {
    await page.getByRole('button', { name: 'Выбрать видео', exact: true }).click()
    const picker = page.getByRole('dialog', { name: 'Выбрать видео', exact: true })
    await picker.getByRole('button', { name: provider, exact: true }).click()
    return picker
  }

  async function search(page, label, provider, action) {
    const picker = await showPicker(page, label)
    await picker.getByRole('button', { name: 'Искать по названию', exact: true }).click()
    const widget = page.locator(`#indexed-${provider}`)
    await widget.waitFor()
    const query = widget.getByRole('textbox').first()
    await query.fill('Анна Каренина', { timeout: 15_000 })
    await query.press('Enter')
    const choose = widget.getByRole('button', { name: action, exact: true }).first()
    await choose.waitFor({ timeout: 20_000 })
    const title = await choose.evaluate((button) => button.parentElement.querySelector('a.gs-title')?.textContent)
    assert.match(title, /Каренин/i)
    t.diagnostic(`${label}. В виджете найдено видео «${title}».`)
    return choose
  }

  async function verifySelected(response, provider) {
    assert.ok(response.ok(), await response.text())
    const { media } = parseMediaLink(response.request().postDataJSON().url)
    assert.equal(media.provider, provider)
    await Promise.all([host, guest].map(async (page) => {
      const frame = page.locator(`#player-stage[data-provider="${provider}"] iframe`)
      await frame.waitFor({ state: 'attached' })
      const remote = new URL(await frame.getAttribute('src'))
      if (provider === 'rutube') assert.equal(remote.pathname.split('/').filter(Boolean).at(-1), media.id)
      else assert.equal(`${remote.searchParams.get('oid')}_${remote.searchParams.get('id')}`, media.id)
    }))
  }

  const rutube = await search(host, 'RUTUBE', 'rutube', 'Открыть в комнате')
  const [queued] = await Promise.all([
    host.waitForResponse((response) => response.url().endsWith('/queue')),
    host.locator('#indexed-rutube').getByRole('button', { name: 'В очередь', exact: true }).first().click(),
  ])
  assert.ok(queued.ok(), await queued.text())
  await guest.waitForFunction(() => document.getElementById('queue-count')?.textContent === '1')
  const rutubePicker = await showPicker(host, 'RUTUBE')
  await rutubePicker.getByRole('button', { name: 'Искать по названию', exact: true }).click()
  const [rutubeSelection] = await Promise.all([
    host.waitForResponse((response) => response.url().endsWith('/source')),
    rutube.click(),
  ])
  await verifySelected(rutubeSelection, 'rutube')

  const vk = await search(guest, 'VK Видео', 'vk', 'Предложить ведущему')
  const [suggestion] = await Promise.all([
    guest.waitForResponse((response) => response.url().endsWith('/suggestion')),
    vk.click(),
  ])
  assert.ok(suggestion.ok(), await suggestion.text())
  const proposed = suggestion.request().postDataJSON().url
  await host.getByRole('button', { name: 'Очередь видео', exact: true }).click()
  const [vkSelection] = await Promise.all([
    host.waitForResponse((response) => response.url().endsWith('/source')),
    host.getByRole('button', { name: 'Открыть', exact: true }).click(),
  ])
  assert.equal(vkSelection.request().postDataJSON().url, proposed)
  await verifySelected(vkSelection, 'vk')

  const linkPicker = await showPicker(host, 'VK Видео')
  await linkPicker.getByRole('textbox', { name: 'Ссылка на видео', exact: true })
    .fill('https://m.vkvideo.ru/video-219793647_456241996')
  const [pasted] = await Promise.all([
    host.waitForResponse((response) => response.url().endsWith('/source')),
    linkPicker.getByRole('button', { name: 'Открыть видео', exact: true }).click(),
  ])
  await verifySelected(pasted, 'vk')
  if (!preview) assert.equal(catalogueRequests, 0, 'Оба запроса выполняет виджет в браузере')
})
