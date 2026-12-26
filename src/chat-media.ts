import { GIF_LIMIT, IMAGE_LIMIT, MAX_ATTACHMENTS, attachmentLabel } from '../shared/chat-media.js'
import type { ChatMediaDraft, Attachment } from '../shared/chat.js'
import { roomHeaders } from './api.js'
import { localGif, remoteGif } from './chat-gifs.js'
import './chat-media.css'

type Draft = {file?: File; url: string; id?: string; gif?: ChatMediaDraft['gif']}

export function bindAttachments(panel: HTMLElement, roomId: string, update: () => void, feedback: (text: string) => void) {
  const pick = panel.querySelector<HTMLInputElement>('#chat-files')!
  const attach = panel.querySelector<HTMLButtonElement>('#chat-attach')!
  const previews = panel.querySelector<HTMLElement>('#chat-previews')!
  const path = '/api/rooms/' + roomId + '/images'
  const drafts: Draft[] = []
  let controller: AbortController | null = null
  let revision = 0
  let locked = false

  function release(draft: Draft) {
    if (!draft.id) return
    void fetch(path + '/' + draft.id, {method:'DELETE', headers:roomHeaders()}).catch(() => {})
    draft.id = undefined
  }
  function clear(sent = false) {
    controller?.abort()
    for (const draft of drafts) {
      if (draft.file) URL.revokeObjectURL(draft.url)
      if (!sent) release(draft)
    }
    drafts.length = 0
    render()
  }
  function render() {
    revision++
    previews.replaceChildren()
    previews.hidden = !drafts.length
    for (const draft of drafts) {
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.setAttribute('aria-label', 'Убрать ' + (draft.file?.name || 'GIF'))
      const thumbnail = new Image()
      thumbnail.alt = ''
      thumbnail.referrerPolicy = 'no-referrer'
      thumbnail.src = draft.url
      remove.append(thumbnail)
      remove.onclick = () => {
        if (locked) return
        if (controller) { controller.abort(); return }
        if (draft.file) URL.revokeObjectURL(draft.url)
        release(draft)
        drafts.splice(drafts.indexOf(draft), 1)
        feedback('')
        render()
      }
      previews.append(remove)
    }
    update()
  }
  function add(files: File[]) {
    if (!files.length || locked || controller || attach.disabled) return
    if (drafts[0]?.gif) return feedback('Сначала отправьте или уберите GIF.')
    if (drafts.length + files.length > MAX_ATTACHMENTS) return feedback('В альбоме может быть до 10 файлов.')
    for (const file of files) {
      if (!['image/png','image/jpeg','image/gif','image/webp'].includes(file.type)) return feedback('Выберите JPG, PNG, WebP или GIF.')
      if (!file.size || file.size > (file.type === 'image/gif' ? GIF_LIMIT : IMAGE_LIMIT)) return feedback('Фото до 10 МБ, GIF до 20 МБ.')
    }
    for (const file of files) drafts.push({file, url:URL.createObjectURL(file)})
    feedback('')
    render()
  }
  attach.onclick = () => pick.click()
  pick.onchange = () => { add(Array.from(pick.files ?? [])); pick.value = '' }
  document.addEventListener('paste', event => {
    if (document.querySelector('dialog[open]') || event.target instanceof HTMLElement && event.target.isContentEditable || event.target instanceof HTMLInputElement
      || event.target instanceof HTMLTextAreaElement && event.target.id !== 'chat-input') return
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length) { event.preventDefault(); add(files) }
  })
  panel.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
  })
  panel.addEventListener('drop', event => {
    if (!event.dataTransfer?.files.length) return
    event.preventDefault()
    add([...event.dataTransfer.files])
  })

  async function upload(): Promise<ChatMediaDraft> {
    if (drafts[0].gif) return {gif:drafts[0].gif}
    controller = new AbortController()
    const signal = controller.signal
    update()
    try {
      for (const [i,draft] of drafts.entries()) {
        if (draft.id) continue
        feedback('Загружаем ' + (i+1) + ' из ' + drafts.length + '…')
        const res = await fetch(path, { method:'POST', body:draft.file, headers:roomHeaders(), signal })
        const data = await res.json()
        if (!res.ok || !data.id) throw new Error(data.error || 'Ошибка загрузки.')
        draft.id = data.id
      }
      return {files:drafts.map(d => d.id!)}
    } finally {
      controller = null
      update()
    }
  }
  return {
    clear, upload,
    expire() { drafts.forEach(release) },
    get busy() { return !!controller },
    get revision() { return revision },
    get hasFiles() { return drafts.length > 0 },
    lock(waiting: boolean, closed: boolean) {
      locked = waiting || closed
      attach.disabled = locked || !!controller
      for (const b of previews.querySelectorAll('button')) b.disabled = locked
    },
    select(gif: ChatMediaDraft['gif'], url: string) {
      if (locked || controller || drafts.length) { feedback('Сначала отправьте или уберите вложение.'); return false }
      drafts.push({gif,url})
      render()
      return true
    },
  }
}

export function createGallery(roomId: string, list: HTMLElement) {
  const modal = document.createElement('dialog')
  modal.className = 'chat-gallery'
  modal.setAttribute('aria-label','Просмотр вложений')
  modal.innerHTML = `<div class="gallery-toolbar"><span></span>
    <button type="button" aria-label="Увеличить или уменьшить">＋</button>
    <a download>Скачать</a><button type="button" aria-label="Закрыть просмотр">×</button></div>
    <div class="gallery-stage"></div>
    <div class="gallery-arrows"><button type="button" aria-label="Предыдущее фото">‹</button>
    <button type="button" aria-label="Следующее фото">›</button></div>`
  document.body.append(modal)
  const count = modal.querySelector('span')!
  const stage = modal.querySelector<HTMLElement>('.gallery-stage')!
  const download = modal.querySelector('a')!
  const [zoom, close, prev, next] = modal.querySelectorAll('button')
  let album: Attachment[] = []
  let current = 0
  let origin: HTMLElement | null = null
  const loads = new WeakMap<HTMLImageElement, AbortController>()

  function stop(img: HTMLImageElement) {
    loads.get(img)?.abort()
    img.removeAttribute('src')
  }
  async function load(img: HTMLImageElement, item: Attachment) {
    const controller = new AbortController()
    loads.set(img, controller)
    const signal = controller.signal
    img.referrerPolicy = 'no-referrer'
    img.alt = attachmentLabel([item])
    img.onerror = () => { if (!signal.aborted) img.alt = 'Недоступно' }
    try {
      const url = item.kind === 'file' ? '/api/rooms/' + roomId + '/images/' + item.id
        : item.kind === 'local' ? localGif(item.id) : await remoteGif(item.id, signal)
      if (!signal.aborted) img.src = url
    } catch { if (!signal.aborted) img.alt = 'GIF недоступна' }
  }
  const items = new WeakMap<HTMLImageElement,Attachment>()
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const img = entry.target as HTMLImageElement
      const item = items.get(img)
      if (!item || !img.isConnected) continue
      if (entry.isIntersecting) {
        if (!img.hasAttribute('src')) void load(img,item)
      } else if (item.kind !== 'file' || item.format === 'gif') stop(img)
    }
  }, {root:list.parentElement})
  function reset() {
    const img = stage.querySelector('img')
    if (img) stop(img)
    stage.replaceChildren()
    stage.classList.remove('zoomed')
    zoom.textContent = '＋'
  }
  function show(index: number) {
    reset()
    current = (index + album.length) % album.length
    const item = album[current]
    const img = new Image()
    stage.append(img)
    void load(img,item)
    count.textContent = (current+1) + ' / ' + album.length
    prev.hidden = next.hidden = album.length < 2
    download.hidden = item.kind === 'giphy'
    download.href = img.src
    download.download = 'NRAVE-' + item.id + '.' + (item.kind === 'file' ? item.format : 'gif')
    if (!modal.open) modal.showModal()
  }
  close.onclick = () => modal.close()
  modal.onclose = () => { reset(); album = []; origin = null }
  prev.onclick = () => show(current-1)
  next.onclick = () => show(current+1)
  zoom.onclick = () => { zoom.textContent = stage.classList.toggle('zoomed') ? '−' : '＋' }
  modal.onkeydown = event => {
    if (event.key === 'ArrowLeft') show(current-1)
    if (event.key === 'ArrowRight') show(current+1)
    event.stopPropagation()
  }
  let start = 0
  stage.ontouchstart = e => { start = e.touches[0].clientX }
  stage.ontouchend = e => {
    const dx = e.changedTouches[0].clientX - start
    if (!stage.classList.contains('zoomed') && Math.abs(dx)>55) show(current + (dx<0 ? 1 : -1))
  }
  new MutationObserver(changes => {
    for (const change of changes) for (const node of change.removedNodes) {
      if (!(node instanceof HTMLElement)) continue
      for (const img of node.querySelectorAll<HTMLImageElement>('.chat-album img')) {
        observer.unobserve(img)
        stop(img)
      }
    }
    if (origin && !origin.isConnected) modal.close()
  }).observe(list,{childList:true})
  return {
    close() { modal.close() },
    open(target: HTMLElement, attachments: Attachment[]) {
      origin = target
      album = attachments
      show(Number(target.dataset.index))
    },
    grid(attachments: Attachment[]) {
      const grid = document.createElement('span')
      grid.className = 'chat-album'
      if (attachments.length === 1 && attachments[0].kind === 'file' && attachments[0].format !== 'gif') {
        grid.classList.add('chat-photo')
      }
      attachments.forEach((item,index) => {
        const img = new Image()
        img.dataset.index = String(index)
        img.draggable = false
        items.set(img,item)
        grid.append(img)
        observer.observe(img)
      })
      return grid
    },
  }
}
