import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { startServer } from '../server/index.js'
import { addChatMessage, newRoom } from '../server/room-state.js'
import { createChatMedia } from '../server/chat-media.js'
import { roomHeaders, watchConnection } from './room-client.js'

test('Вложения выдаются только участникам, альбом и GIF переживают перезапуск', {timeout:65000}, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nrave-album-'))
  let app = await startServer({port:0,dataDirectory})
  const browser = await chromium.launch({executablePath:process.env.NRAVE_CHROMIUM_EXECUTABLE})
  t.after(async () => {
    await browser.close()
    await app.close()
    await rm(dataDirectory, {recursive:true,force:true})
  })
  const host = await browser.newPage({viewport:{width:1440,height:900}})
  const guest = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const ready = page => page.waitForSelector('#connection[data-state="connected"]',{state:'attached'})
  for (const page of [host,guest]) {
    page.setDefaultTimeout(7000)
    watchConnection(page)
    page.on('pageerror', e => t.diagnostic(e.message))
  }
  await host.goto(app.origin)
  await host.click('#create-room')
  await ready(host)
  const room = new URL(host.url()).pathname
  const endpoint = () => app.origin + '/api/rooms/' + room.split('/')[2]
  const post = (action, data) => host.request.post(endpoint() + '/' + action, {headers:roomHeaders(host,app.origin),data})
  const invite = await (await post('invite',{})).json()
  await guest.goto(host.url() + '#invite=' + invite.token)
  await ready(guest)
  const snap = async (page,name) => {
    if (process.env.NRAVE_SNAPSHOTS) await page.screenshot({path:'.cache/chat-' + name + '.png'})
  }
  try {
    assert.equal((await post('images', Buffer.from('not a real image'))).status(),422)
    await host.setInputFiles('#chat-files',['public/nrave-icon-192.png','src/assets/gifs/haha.gif'])
    await host.fill('#chat-input','Проверка альбома')
    await snap(host,'preview')
    await host.click('#chat-send')
    await guest.waitForFunction(() => [...document.querySelectorAll('.chat-album img')].filter(i => i.naturalWidth).length === 2)
    const url = await guest.locator('.chat-album img').first().getAttribute('src')
    assert.equal((await fetch(app.origin+url)).status,403)
    assert.equal((await guest.request.get(app.origin+url)).headers()['content-type'],'image/webp')
    const anim = await guest.locator('.chat-album img').last().getAttribute('src')
    assert.ok((await sharp(await (await guest.request.get(app.origin+anim)).body()).metadata()).pages > 1)
    await guest.waitForTimeout(350)
    await snap(guest,'album')
    await guest.locator('.chat-album img').first().tap()
    await guest.waitForSelector('.chat-gallery[open]')
    await snap(guest,'gallery')
    const [download] = await Promise.all([guest.waitForEvent('download'),guest.click('.gallery-toolbar a')])
    assert.match(download.suggestedFilename(), /[.]webp$/)
    assert.equal(await download.failure(),null)
    await guest.click('[aria-label="Следующее фото"]')
    await guest.locator('.gallery-stage').evaluate(stage=>{
      for(const [type,clientX] of [['touchstart',50],['touchend',210]]) {
        const point = new Touch({identifier:1,target:stage,clientX,clientY:100})
        stage.dispatchEvent(new TouchEvent(type,{touches:type==='touchstart'?[point]:[],changedTouches:[point]}))
      }
    })
    assert.equal(await guest.innerText('.gallery-toolbar span'),'1 / 2')
    await guest.click('[aria-label="Следующее фото"]')
    assert.equal(await guest.innerText('.gallery-toolbar span'),'2 / 2')
    await guest.click('[aria-label="Увеличить или уменьшить"]')
    await guest.waitForSelector('.gallery-stage.zoomed')
    await guest.click('[aria-label="Закрыть просмотр"]')
    await guest.tap('#chat-emoji-toggle')
    await guest.getByRole('button',{name:'GIF',exact:true}).tap()
    await guest.waitForFunction(() => {
      const gifs = [...document.querySelectorAll('.gif-grid img')]
      return gifs.length === 12 && gifs.every(img => img.naturalWidth > 0)
    })
    await snap(guest,'gifs')
    await guest.fill('.gif-search input','кот')
    await guest.locator('.gif-grid button').tap()
    await host.waitForFunction(() => document.querySelectorAll('.chat-album img')[2]?.naturalWidth > 0)
    assert.equal(await host.locator('.media-options').count(), 0)
    await host.locator('.chat-album img').last().click({button:'right'})
    await host.click('#chat-reply-action')
    assert.equal(await host.innerText('#chat-reply-text'),'GIF')
    await host.fill('#chat-input','Мяу')
    await host.click('#chat-send')
    await guest.waitForSelector('.message-quote')
    await host.waitForTimeout(350)
    await snap(host,'desktop')
    await app.close()
    app = await startServer({port:0,dataDirectory})
    await host.goto(app.origin+room)
    await ready(host)
    assert.equal((await host.request.get(app.origin+url)).status(),200)
    await host.waitForSelector('.chat-album')
    assert.equal(await host.locator('.chat-album').count(),2)
    assert.ok((await post('close',{})).ok())
    assert.equal((await host.request.get(app.origin+url)).status(),403)
    assert.ok(!(await readdir(join(dataDirectory,'nrave-rooms-v1'))).some(f=>f.startsWith('nrave-video-')))
  } catch (e) {
    for (const p of [host,guest]) {
      await snap(p,p===host?'fail-host':'fail-guest')
      t.diagnostic(await p.locator('#chat-panel').allInnerTexts())
    }
    throw e
  }
})

test('Чат отклоняет чужие вложения и удаляет вытесненные из истории файлы', async () => {
  const room = newRoom('abcdefghijklmnop','host',0,0)
  const deleted = []
  const media = createChatMedia({delete:async keys=>deleted.push(...keys)},()=>room,assert.fail)
  const message = {id:'a'.repeat(24),epoch:0,text:'',files:['unknown']}
  assert.ok(addChatMessage(room,'host',message,0,media.resolve).response.expired)
  assert.equal(addChatMessage(room,'host',{...message,files:undefined,gif:{kind:'local',id:'unknown'}},0).response.type,'chat-error')
  const first = addChatMessage(room,'host',message,0,()=>[{kind:'file',id:'file1',format:'webp',size:10}])
  media.commit(room,first)
  assert.equal(addChatMessage(room,'host',message,1,media.resolve).response.entry.sequence,1)
  for (let i=1;i<=80;i++) {
    const result = addChatMessage(room,'host',{epoch:0,id:String(i).padStart(24,'0'),text:'ok'},i*5000)
    media.commit(room,result)
  }
  assert.deepEqual(deleted,[room.id+'/images/file1'])
})

test('Чат сохраняет порядок при задержке фото и защищает черновик при открытии', {timeout:30000}, async t => {
  const app = await startServer({port:0})
  const browser = await chromium.launch({executablePath:process.env.NRAVE_CHROMIUM_EXECUTABLE})
  t.after(async () => { await browser.close(); await app.close() })
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(app.origin)
  await page.click('#create-room')
  await page.waitForSelector('#connection[data-state="connected"]', {state:'attached'})
  const launcher = page.locator('.chat-launcher')
  const input = page.locator('#chat-input')
  await launcher.hover()
  await input.hover()
  await page.setInputFiles('#chat-files', 'public/nrave-icon-192.png')
  await page.waitForSelector('#chat-previews img')
  await page.mouse.move(100,100)
  await launcher.waitFor()
  const box = await launcher.boundingBox()
  await page.mouse.move(box.x - 6, box.y + 24)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#chat-input')).opacity === '1')
  await page.mouse.click(box.x + 24, box.y + 24)
  assert.equal(await page.evaluate(() => document.activeElement.id), 'chat-input')
  assert.equal(await page.locator('#chat-previews img').count(), 1)
  const release = Promise.withResolvers()
  await page.route('**/images', async route => { await release.promise; await route.continue() })
  await input.fill('Фото')
  await input.press('Enter')
  assert.equal(await input.inputValue(), '')
  await page.keyboard.type('two')
  await page.keyboard.press('Enter')
  assert.equal(await input.inputValue(), '')
  release.resolve()
  await page.locator('#chat-messages li').nth(1).waitFor({state:'attached'})
  assert.deepEqual(await page.locator('#chat-messages .message-content').allTextContents(), ['Фото','two'])
  assert.equal(await page.locator('#chat-messages .chat-album').count(), 1)
})

test('Чат сообщает точный остаток ограничения на отправку', () => {
  const room = newRoom('test', 'host', 0)
  const send = (n, now) => addChatMessage(room, 'host', {epoch:0, id:String(n).padStart(24,'0'), text:'test'}, now)
  for (let i=1; i<=5; i++) assert.ok(send(i, i*100).update)
  assert.equal(send(6, 880).response.retryAfterMs, 3220)
  assert.equal(send(6, 4099).response.retryAfterMs, 1)
  assert.ok(send(6, 4100).update)
})

test('Буфер, перетаскивание, повторная отправка, реакции и галерея при воспроизведении', {timeout:45000}, async t => {
  const app = await startServer({port:0})
  t.after(app.close)
  const browser = await chromium.launch({executablePath:process.env.NRAVE_CHROMIUM_EXECUTABLE})
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1280,height:800}})
  page.setDefaultTimeout(8000)
  await page.goto(app.origin)
  await page.click('#create-room')
  await page.waitForSelector('#connection[data-state="connected"]',{state:'attached'})
  await page.waitForFunction(()=>document.querySelector('#room-video')?.readyState>=3)
  await page.locator('#room-video').evaluate(v=>{v.muted=true;void v.play()})
  await page.waitForFunction(()=>document.querySelector('#room-video').currentTime>0.2)
  await page.hover('.chat-launcher')
  await page.hover('#chat-input')
  await page.evaluate(async ()=>{
    const blob = await (await fetch('/nrave-icon-192.png')).blob()
    const files = new DataTransfer()
    files.items.add(new File([blob],'shot.png',{type:'image/png'}))
    document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:files}))
    document.querySelector('#chat-panel').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:files}))
  })
  assert.equal(await page.locator('#chat-previews img').count(),2)
  await page.locator('#chat-previews button').last().click()
  await page.fill('#chat-input','Тест')
  await page.route('**/images', r => r.abort(), {times:1})
  await page.click('#chat-send')
  await page.getByText('Не удалось загрузить. Повторите отправку.').waitFor()
  assert.equal(await page.inputValue('#chat-input'),'Тест')
  assert.equal(await page.locator('#chat-previews img').count(),1)
  await page.click('#chat-send')
  await page.waitForSelector('.chat-album img')
  await page.locator('.chat-album img').dblclick()
  await page.waitForSelector('.message-reactions button')
  await page.click('.chat-album img')
  await page.waitForSelector('.chat-gallery[open]')
  const time = await page.locator('#room-video').evaluate(v=>v.currentTime)
  await page.waitForFunction(t=>document.querySelector('#room-video').currentTime>t+0.3,time)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.chat-gallery',{state:'hidden'})
  for (let i=0; i<4; i++) {
    await page.click('#chat-emoji-toggle')
    await page.getByRole('button',{name:'GIF',exact:true}).click()
    await page.locator('.gif-grid button').nth(i).click()
    await page.waitForFunction(n=>document.querySelectorAll('.chat-album img').length===n,i+2)
  }
  await page.waitForFunction(()=>document.querySelectorAll('.chat-album img')[1].getBoundingClientRect().bottom
    < document.querySelector('#chat-log').getBoundingClientRect().top)
  await page.waitForFunction(()=>!document.querySelectorAll('.chat-album img')[1].hasAttribute('src'))
  await page.waitForTimeout(300)
  await page.locator('#chat-log').evaluate(el=>{el.scrollTop=0})
  await page.waitForFunction(()=>document.querySelectorAll('.chat-album img')[1].naturalWidth>0)
})

test('Внешний поиск включается ключом и отправляет только ID GIF', {timeout:40000}, async t => {
  const {build} = await import('vite')
  const {output} = await build({
    configFile:false, logLevel:'silent', define:{'import.meta.env.VITE_GIPHY_API_KEY':JSON.stringify('test-placeholder')},
    build:{write:false,copyPublicDir:false,chunkSizeWarningLimit:1000},
  })
  const app = await startServer({port:0})
  const browser = await chromium.launch({executablePath:process.env.NRAVE_CHROMIUM_EXECUTABLE})
  t.after(async () => { await browser.close(); await app.close() })
  const host = await browser.newPage()
  const guest = await browser.newPage()
  const searches = []
  const sent = []
  for (const page of [host,guest]) {
    page.on('pageerror',e=>t.diagnostic(e.message))
    page.on('response',r=>{if(r.status()>=400)t.diagnostic([r.status(),new URL(r.url()).pathname])})
    page.on('console',m=>{if(m.type()==='error')t.diagnostic(m.text())})
    page.setDefaultTimeout(6000)
    watchConnection(page)
    await page.route(app.origin+'/assets/*.js',route=>{
      const path = new URL(route.request().url()).pathname
      const asset = output.find(o=>o.isEntry && path.startsWith('/assets/index-') || o.fileName===path.slice(1))
      if(!asset) return route.continue()
      return route.fulfill({body:asset.code,contentType:'text/javascript'})
    })
    await page.route('https://**.giphy.com/**', async route => {
      const url = new URL(route.request().url())
      if (url.hostname==='media.giphy.com') return route.fulfill({path:'src/assets/gifs/cat.gif',contentType:'image/gif'})
      const file = {url:'https://media.giphy.com/test.gif'}
      const item = {id:'testCat',title:'Кошка',images:{fixed_width:file,fixed_width_small:file}}
      searches.push(url)
      await route.fulfill({json:{data:url.pathname.endsWith('/testCat') ? item : [item]},headers:{'Access-Control-Allow-Origin':'*'}})
    })
  }
  host.on('websocket',ws=>ws.on('framesent',frame=>{
    if(ws.url().endsWith('/socket')) sent.push(JSON.parse(frame.payload.toString()))
  }))
  await host.goto(app.origin)
  await host.click('#create-room')
  await host.waitForSelector('#connection[data-state="connected"]',{state:'attached'})
  const endpoint = app.origin+'/api/rooms/'+new URL(host.url()).pathname.split('/')[2]
  const invite = await host.request.post(endpoint+'/invite',{headers:roomHeaders(host,app.origin),data:{}})
  await guest.goto(host.url()+'#invite='+(await invite.json()).token)
  await guest.waitForSelector('#connection[data-state="connected"]',{state:'attached'})
  await host.hover('.chat-launcher')
  await host.click('#chat-emoji-toggle')
  await host.getByRole('button',{name:'GIPHY',exact:true}).click()
  await host.fill('.gif-search input','кот')
  await host.click('.gif-grid button')
  await guest.waitForFunction(()=>document.querySelector('.chat-album img')?.naturalWidth>0)
  assert.ok(searches.some(u=>u.searchParams.get('q')==='кот'))
  assert.deepEqual(sent.find(m=>m.type==='chat-send').gif,{kind:'giphy',id:'testCat'})
})

test('ПКМ и двойной ЛКМ работают по всей строке, фото сохраняет разрешение и пиксели', {timeout:40000}, async t => {
  const app = await startServer({port:0})
  const browser = await chromium.launch({executablePath:process.env.NRAVE_CHROMIUM_EXECUTABLE})
  t.after(async () => { await browser.close(); await app.close() })
  const page = await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(6500)
  await page.goto(app.origin)
  await page.click('#create-room')
  await page.waitForSelector('#connection[data-state="connected"]',{state:'attached'})
  const menu = page.locator('#chat-actions')
  const rows = page.locator('#chat-messages li')
  const send = async text => {
    await page.fill('#chat-input', text)
    await page.click('#chat-send')
    await page.getByText(text,{exact:true}).waitFor()
    await page.waitForTimeout(350)
  }
  const blank = {x:4,y:16}
  await send('выфыв')
  const first = rows.first()
  await first.click({position:blank})
  await page.waitForTimeout(380)
  assert.ok(await menu.isHidden())
  await first.click({button:'right',position:blank})
  await menu.getByRole('button',{name:'Огонь',exact:true}).click()
  await first.locator('[data-reaction="fire"]').waitFor()
  await send('Ещё')
  const second = rows.nth(1)
  await second.dblclick({position:blank})
  await second.locator('[data-reaction="fire"]').waitFor()
  assert.ok(await menu.isHidden())
  assert.equal(await second.locator('time').count(),0)
  await second.locator('.message-text').click({button:'right'})
  await menu.waitFor()
  await page.keyboard.press('Escape')
  await page.click('#chat-emoji-toggle')
  await page.getByRole('button',{name:'GIF',exact:true}).click()
  await page.getByTitle('Ура!').click()
  const party = rows.nth(2).locator('img')
  await page.waitForFunction(()=>document.querySelector('.chat-album img')?.naturalWidth===640)
  await page.waitForTimeout(380)
  const snap = async name => {
    if(process.env.NRAVE_SNAPSHOTS) await page.locator('#chat-panel').screenshot({path:'.cache/row-'+name+'.png'})
  }
  await snap('party')
  await party.click({button:'right'})
  await menu.waitFor()
  await snap('menu')
  await page.keyboard.press('Escape')
  await party.dblclick()
  await rows.nth(2).locator('[data-reaction="fire"]').waitFor()
  assert.ok(await page.locator('.chat-gallery').isHidden())
  const source = await sharp(Buffer.from('<svg width="3840" height="320"><rect width="3840" height="320" fill="#123456"/><path d="M0 0L3840 319" stroke="red"/></svg>')).png().toBuffer()
  await page.setInputFiles('#chat-files',{name:'screen.png',mimeType:'image/png',buffer:source})
  await page.click('#chat-send')
  await page.waitForFunction(()=>document.querySelector('.chat-photo img')?.naturalWidth===3840)
  assert.ok(await page.locator('.chat-photo img').evaluate(img => {
    const frame = img.closest('.message-bubble')
    const bounds = frame.getBoundingClientRect()
    const photo = img.getBoundingClientRect()
    return getComputedStyle(frame).backgroundColor === 'rgba(0, 0, 0, 0)'
      && Math.abs(photo.width / 12 - photo.height) < 1
      && photo.width === bounds.width && photo.height === bounds.height
  }))
  const url = await page.locator('.chat-photo img').getAttribute('src')
  const result = await (await page.request.get(app.origin+url)).body()
  const pixels = bytes => sharp(bytes).ensureAlpha().raw().toBuffer()
  assert.ok((await pixels(source)).equals(await pixels(result)))
})
