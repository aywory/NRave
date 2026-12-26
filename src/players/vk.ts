import type { MediaSource } from '../../shared/playback.js'
import { iframeActions, iframeFor, loadSdk } from './iframe.js'
import { validDuration, type Player, type Report } from './player.js'

type Vk = {
  play: () => void
  pause: () => void
  seek: (time: number) => void
  getCurrentTime: () => number
  getDuration: () => number
  getState: () => string
  isMuted: () => boolean
  mute: () => void
  unmute: () => void
  destroy: () => void
  on: (name: string, handler: () => void) => void
}

declare global {
  interface Window {
    VK?: { VideoPlayer?: (iframe: HTMLIFrameElement) => Vk }
  }
}

export function vkPlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  let api: Vk | null = null
  let iframe: HTMLIFrameElement | null = null
  let ready = false
  let destroyed = false
  let error: string | null = null
  let activation = false
  let showingAd = false
  let desiredMute = muted
  const actions = iframeActions(report)

  function fail(detail: string) {
    if (destroyed) return
    window.clearTimeout(timeout)
    error = detail
    report()
  }
  const timeout = window.setTimeout(() => fail('VK Видео не открыло ролик во встроенном плеере. Попробуйте адрес из кода для встраивания или другой ролик.'), 18_000)
  void loadSdk('https://vkvideo.ru/js/api/videoplayer.js', () => Boolean(window.VK?.VideoPlayer)).then(() => {
    if (destroyed) return
    const frame = iframeFor(media, new URL(media.embedUrl!))
    iframe = frame
    frame.addEventListener('load', () => {
      if (destroyed) return
      try {
        const player = window.VK!.VideoPlayer!(frame)
        api = player
        player.on('inited', () => {
          window.clearTimeout(timeout)
          error = null
          ready = true
          if (desiredMute) player.mute()
          else player.unmute()
          report()
        })
        // VK may report the paused state in timeupdate before emitting paused.
        // Forward that transition once, before reconciliation can restart playback.
        let playing = false
        const paused = () => {
          if (!playing) return
          playing = false
          actions.received('pause')
        }
        player.on('timeupdate', () => {
          if (playing && !showingAd && player.getState() === 'paused') paused()
          else report()
        })
        player.on('volumechange', () => report())
        for (const name of ['started', 'resumed']) {
          player.on(name, () => {
            playing = true
            const startedAfterBlock = activation
            activation = false
            actions.received('play', startedAfterBlock ? 'activated' : 'play')
          })
        }
        player.on('paused', paused)
        player.on('seeked', () => actions.received('seek'))
        player.on('ended', () => report('ended'))
        player.on('error', () => fail('VK Видео не смогло открыть ролик во встроенном плеере.'))
        player.on('recommendationClicked', () => fail('В плеере открылась рекомендация. Вернитесь к ролику комнаты.'))
        player.on('autoplaySoundProhibited', () => { activation = true; actions.clear('play'); report() })
        player.on('adStarted', () => { showingAd = true; report() })
        player.on('adCompleted', () => { showingAd = false; report() })
      } catch {
        fail('Не удалось подключить управление плеером VK Видео.')
      }
    }, { once: true })
    stage.replaceChildren(frame)
  }).catch(() => fail('Не удалось загрузить API плеера VK Видео.'))

  return {
    read() {
      const state = api?.getState()
      const mode = !ready ? 'loading' : showingAd ? 'ad' : state === 'playing' ? 'playing' : state === 'ended' ? 'ended' : 'paused'
      const duration = api ? validDuration(api.getDuration()) : null
      return { ready, seekable: ready && duration !== null, position: api?.getCurrentTime() ?? 0, duration, mode, error,
        needsActivation: activation, muted: ready ? api?.isMuted() : undefined }
    },
    play() {
      activation = false
      actions.expect('play')
      api?.play()
    },
    pause() {
      actions.expect('pause')
      api?.pause()
    },
    seek(position) {
      actions.expect('seek')
      api?.seek(position)
    },
    setMuted(value) {
      desiredMute = value
      if (ready) {
        if (value) api?.mute()
        else api?.unmute()
      }
    },
    destroy() {
      destroyed = true
      window.clearTimeout(timeout)
      api?.destroy()
      iframe?.remove()
    },
  }
}
