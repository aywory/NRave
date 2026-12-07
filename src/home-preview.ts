import springPoster from './assets/home-spring-poster.webp'
import springVideo from './assets/home-spring-preview.mp4'
import { bindPlatformPanel } from './platform-panel.js'
import { mediaToolbarMarkup } from './media-toolbar.js'

export function homePreviewMarkup() {
  return `<section class="home-preview" id="home-preview" aria-label="Превью комнаты NRAVE">
    <header class="home-preview-header">
      <span class="brand home-preview-brand"><span class="brand-mark" aria-hidden="true"></span>NRAVE</span>
      <div class="home-preview-tools">
        ${mediaToolbarMarkup(true)}
        <span class="home-preview-tool home-preview-invite" aria-hidden="true"><span class="copy-icon"></span></span>
        <details class="home-preview-credits">
          <summary class="home-preview-tool" aria-label="О видео Spring"><span class="home-preview-more" aria-hidden="true"></span></summary>
          <div class="home-preview-credit-panel">
            <strong>Spring</strong>
            <p>© <a href="https://studio.blender.org/projects/spring/pages/about/" target="_blank" rel="noopener">Blender Foundation</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a></p>
            <p>Фрагмент с кадрированием</p>
          </div>
        </details>
      </div>
    </header>
    <div class="home-preview-layout">
      <div class="home-preview-stage">
        <video aria-label="Spring, фильм Blender Studio" muted playsinline preload="none" poster="${springPoster}" src="${springVideo}"></video>
        <button class="home-preview-play" type="button" aria-label="Воспроизвести Spring"><span class="play-icon" aria-hidden="true"></span></button>
        <p class="home-preview-playback-error" role="status" hidden>Не удалось запустить Spring. Попробуй ещё раз.</p>
      </div>
      <aside class="home-preview-chat" aria-label="Пример чата">
        <div class="home-preview-chat-heading">
          <strong class="home-preview-peer">Северный Енот</strong>
          <span class="home-preview-owner">Управляешь ты</span>
          <span class="home-preview-presence"><span aria-hidden="true"></span>Готов к просмотру</span>
        </div>
        <ol class="home-preview-messages" aria-label="Пример переписки">
          <li class="message-peer"><div class="message-bubble">
            <p>Я на месте 👋</p>
            <div class="message-footer"><span class="home-preview-reaction" role="img" aria-label="Реакция «Сердце»">❤️</span><time class="message-time" datetime="21:14">21:14</time></div>
          </div></li>
          <li class="message-own"><div class="message-bubble">
            <blockquote class="message-quote"><span>Я на месте 👋</span></blockquote>
            <p>Тогда включаю!</p>
            <div class="message-footer"><time class="message-time" datetime="21:14">21:14</time></div>
          </div></li>
          <li class="message-peer"><div class="message-bubble">
            <p>Погнали 😀</p>
            <div class="message-footer"><time class="message-time" datetime="21:15">21:15</time></div>
          </div></li>
        </ol>
        <div class="home-preview-compose" aria-hidden="true">
          <span class="home-preview-field">Сообщение</span>
          <span class="home-preview-tool"><span class="emoji-icon"></span></span>
          <span class="home-preview-tool home-preview-send"><span class="chat-send-icon"></span></span>
        </div>
      </aside>
    </div>
  </section>`
}

export function bindHomePreview(preview: HTMLElement) {
  const toolbar = preview.querySelector<HTMLElement>('#media-toolbar')!
  const queueToggle = toolbar.querySelector<HTMLButtonElement>('#queue-toggle')!
  const queue = toolbar.querySelector<HTMLElement>('#room-queue')!
  const credits = preview.querySelector<HTMLDetailsElement>('.home-preview-credits')!
  const video = preview.querySelector<HTMLVideoElement>('video')!
  const play = preview.querySelector<HTMLButtonElement>('.home-preview-play')!
  const playbackError = preview.querySelector<HTMLElement>('.home-preview-playback-error')!
  for (const control of toolbar.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button:not(#choose-video, #queue-toggle), input')) {
    control.disabled = true
  }

  function setQueueOpen(open: boolean) {
    queue.hidden = !open
    queueToggle.setAttribute('aria-expanded', String(open))
    queue.classList.toggle('queue-opening', open)
  }

  const panel = bindPlatformPanel(toolbar, () => setQueueOpen(false))
  queueToggle.addEventListener('click', () => {
    queueToggle.focus({ preventScroll: true })
    setQueueOpen(Boolean(queue.hidden))
  })
  toolbar.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || queue.hidden) return
    event.preventDefault()
    setQueueOpen(false)
    queueToggle.focus({ preventScroll: true })
  })
  document.addEventListener('click', (event) => {
    if (event.target instanceof Node && !credits.contains(event.target)) credits.open = false
  })
  video.addEventListener('playing', () => {
    video.controls = true
    play.hidden = true
    playbackError.hidden = true
  })
  video.addEventListener('error', () => {
    video.controls = false
    play.hidden = false
    playbackError.hidden = false
  })
  play.addEventListener('click', async () => {
    play.disabled = true
    playbackError.hidden = true
    if (video.error) video.load()
    try {
      await video.play()
    } catch {
      playbackError.hidden = false
    } finally {
      play.disabled = false
    }
  })

  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      if (play.hidden || play.disabled) return
      video.muted = true
      void video.play().catch(() => {})
    })
    observer.observe(video)
  }

  return () => video.paused && !play.disabled && !panel.visible && !credits.open
}
