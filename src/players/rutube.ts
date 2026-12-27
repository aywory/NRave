import { PLAYBACK_END_WINDOW_SECONDS, type MediaSource } from '../../shared/playback.js'
import { iframeFor } from './iframe.js'
import { validDuration, type BufferedRange, type PlaybackMode, type Player, type Report } from './player.js'

type RutubeFrame = { iframe: HTMLIFrameElement; previousId?: string }

export function rutubePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report, startPosition: number | undefined,
  autoplay: boolean, reuse?: RutubeFrame): Player {
  const url = new URL(media.embedUrl!)
  url.searchParams.set('autoplay', String(autoplay))
  if (autoplay) url.searchParams.set('autostartmute', String(muted))
  if (startPosition !== undefined) {
    if (startPosition >= 1) url.searchParams.set('t', String(Math.floor(startPosition)))
    else url.searchParams.delete('t')
  }
  let frame = reuse?.iframe ?? iframeFor(media, url)
  let switchingVideo = Boolean(reuse)
  let switchedAt = -Infinity
  let switchTimeout = 0
  const listeners = new AbortController()
  let ready = false
  let error: string | null = null
  let embedBlocked = false
  let loadWarning: string | null = null
  let duration = media.duration
  let position = 0
  let positionAt = 0
  let reportedPosition: number | null = null
  let reportedAt = 0
  let lastAdvanceAt = 0
  let contentReady = false
  let contentStarted = false
  let playback: 'paused' | 'playing' | 'ended' = 'paused'
  let buffering = false
  let bufferingAt = 0
  let bufferedRanges: BufferedRange[] | undefined
  let advert: 'pending' | 'playing' | 'finished' | null = null
  let advertContentTime: { time: number; receivedAt: number } | null = null
  let advertTimeout = 0
  let pauseDuringAnnouncement = false
  let desiredMute = muted
  let playRequestedAt: number | null = null
  let pauseRequest: { startedAt: number | null; sentAt: number; confirmed: boolean } | null = null
  type SeekRequest = {
    target: number
    from: number | null
    sentAt: number
    finished: boolean
    wasPlaying: boolean
    subsequentSeek: boolean
    matchedAt: number | null
    revertedAt: number | null
  }
  let seekRequest: SeekRequest | null = null
  let seekConfirmationTimer = 0

  function send(type: string, data: object = {}) {
    frame.contentWindow?.postMessage(JSON.stringify({ type, data }), url.origin)
  }

  function modeAt(now: number): PlaybackMode {
    if (!ready) return 'loading'
    if (advert) return 'ad'
    if (buffering) return now - bufferingAt < 4000 ? 'buffering' : 'paused'
    return playback === 'playing' && now - lastAdvanceAt >= 2200 ? 'paused' : playback
  }

  function currentPosition() {
    const now = performance.now()
    if (modeAt(now) !== 'playing') return position
    const advance = Math.max(0, Math.min(0.4, (now - positionAt) / 1000))
    return Math.min(position + advance, duration ?? Infinity)
  }

  function needsActivation() {
    const now = performance.now()
    return playRequestedAt !== null && modeAt(now) === 'paused' && now - playRequestedAt >= 4000
  }

  function clearSeek() {
    window.clearTimeout(seekConfirmationTimer)
    seekConfirmationTimer = 0
    seekRequest = null
  }

  function nearSeekTarget(request: SeekRequest, time: number, now: number) {
    const elapsed = request.matchedAt === null ? 0 : (now - request.matchedAt) / 1000
    return time >= request.target - 0.65 && time <= request.target + elapsed + 0.65
  }

  function backAtPreviousPosition(request: SeekRequest, time: number, now: number) {
    const elapsed = (now - request.sentAt) / 1000
    return request.from !== null && Math.abs(request.from - request.target) > 4
      && time >= request.from - 0.8 && time <= request.from + elapsed + 0.8
  }

  function followSeek(advancing = false) {
    const request = seekRequest
    if (!request || reportedPosition === null) return
    const now = performance.now()
    if (nearSeekTarget(request, reportedPosition, now)) {
      const matched = request.matchedAt !== null
      if (!matched) {
        if (!request.finished && !advancing) return
        request.matchedAt = now
        request.revertedAt = null
      }
      if (seekConfirmationTimer || (request.wasPlaying && playback === 'playing' && !(matched && advancing))) return
      // The iframe can report the target before the playback clock has moved there.
      seekConfirmationTimer = window.setTimeout(() => {
        clearSeek()
        report()
      }, 550)
    } else if (request.matchedAt !== null) {
      window.clearTimeout(seekConfirmationTimer)
      seekConfirmationTimer = 0
      request.matchedAt = null
      request.finished = false
      if (backAtPreviousPosition(request, reportedPosition, now)) request.revertedAt = now
    }
  }

  function applyingSeek(now: number) {
    return seekRequest !== null && now - seekRequest.sentAt < (buffering ? 12_000 : 4000)
  }

  function awaitingPause(now: number) {
    return pauseRequest !== null && !pauseRequest.confirmed && now - pauseRequest.sentAt <= 1200
  }

  function contentWasSeeked(time: number, receivedAt: number) {
    if (!contentReady || reportedPosition === null) return false
    if (seekRequest && applyingSeek(receivedAt) && ((!seekRequest.subsequentSeek && seekRequest.matchedAt === null)
      || nearSeekTarget(seekRequest, time, receivedAt) || backAtPreviousPosition(seekRequest, time, receivedAt))) return false
    const advance = time - reportedPosition
    const elapsed = (receivedAt - reportedAt) / 1000
    const forwardLimit = playback === 'playing' ? Math.max(0.65, elapsed * 2 + 0.35) : 0.65
    return advance < -0.65 || advance > forwardLimit
  }

  function startAdvert(state: 'pending' | 'playing') {
    if (state === 'pending' && advert) return
    position = currentPosition()
    advert = state
    advertContentTime = null
    pauseDuringAnnouncement = false
    if (state === 'pending') scheduleAdvertRecovery()
    else window.clearTimeout(advertTimeout)
  }

  function endAdvert() {
    if (!advert || advert === 'finished') return
    advert = 'finished'
    pauseDuringAnnouncement = false
    scheduleAdvertRecovery()
  }

  function scheduleAdvertRecovery() {
    window.clearTimeout(advertTimeout)
    // An unconfirmed announcement or a completed ad can be followed by a silent paused frame.
    advertTimeout = window.setTimeout(() => {
      const deferredPause = pauseDuringAnnouncement
      const event = finishAdvert()
      if (event === 'seek') report('seek', true)
      if (deferredPause) changeState('pause')
      else if (event === 'resume') report('resync')
    }, 1200)
  }

  function finishAdvert() {
    if (!advert) return null
    window.clearTimeout(advertTimeout)
    let event: 'resume' | 'seek' = 'resume'
    if (advertContentTime) {
      // The advert announcement can be followed by the new content position and no actual ad.
      if (advert === 'pending' && contentWasSeeked(advertContentTime.time, advertContentTime.receivedAt)) {
        clearSeek()
        event = 'seek'
      }
      reportedPosition = position = advertContentTime.time
      reportedAt = advertContentTime.receivedAt
      followSeek()
    }
    advert = null
    advertContentTime = null
    pauseDuringAnnouncement = false
    positionAt = performance.now()
    return event
  }

  function fail(detail: string) {
    window.clearTimeout(timeout)
    window.clearTimeout(advertTimeout)
    error = detail
    report()
  }

  function markReady() {
    window.clearTimeout(timeout)
    loadWarning = null
    ready = true
    send(desiredMute ? 'player:mute' : 'player:unMute')
  }

  function finishPlayback() {
    if (!contentStarted || playback === 'ended') return
    if (advert === 'playing' && (duration === null || reportedPosition === null
      || duration - reportedPosition > PLAYBACK_END_WINDOW_SECONDS)) return
    finishAdvert()
    clearSeek()
    position = duration ?? position
    playback = 'ended'
    buffering = false
    playRequestedAt = null
    report('ended')
  }

  function changeState(state: unknown, fromProvider = true) {
    switch (state) {
      case 'advert':
        startAdvert('pending')
        break
      case 'playing': {
        const now = performance.now()
        // A user can press Play while a seek from a paused frame is still being acknowledged.
        const seekFromPause = seekRequest?.wasPlaying === false && advert === null
        const nativePlay = fromProvider && playback !== 'playing' && playRequestedAt === null && !awaitingPause(now)
          && (!applyingSeek(now) || seekFromPause)
        const afterAdvert = finishAdvert()
        playRequestedAt = null
        if (nativePlay) pauseRequest = null
        buffering = false
        playback = 'playing'
        contentReady = true
        contentStarted = true
        lastAdvanceAt = now
        positionAt = now
        if (afterAdvert) send(desiredMute ? 'player:mute' : 'player:unMute')
        if (afterAdvert === 'seek') report('seek', true)
        if (nativePlay) report('play', true)
        else if (afterAdvert === 'resume') report('resync')
        else if (!afterAdvert) report()
        return
      }
      case 'pause':
      case 'paused': {
        if (advert === 'playing' || playback === 'ended') return
        if (advert === 'pending' && (!contentStarted || !advertContentTime)) {
          pauseDuringAnnouncement = true
          return
        }
        const afterAdvert = advert === 'finished'
        const advertEvent = finishAdvert()
        const now = performance.now()
        // Only treat a pause as a command acknowledgement if we sent a pause.
        const nativePause = playback === 'playing' && !awaitingPause(now)
        if (nativePause && !seekRequest && duration !== null && reportedPosition !== null && reportedPosition >= duration) {
          finishPlayback()
          return
        }
        if (pauseRequest) pauseRequest.confirmed = true
        position = currentPosition()
        if (playback === 'playing') playRequestedAt = null
        buffering = false
        playback = 'paused'
        lastAdvanceAt = 0
        followSeek()
        if (afterAdvert) report('resync')
        else {
          if (advertEvent === 'seek') report('seek', true)
          if (nativePause) report('pause', true)
          else if (advertEvent !== 'seek') report()
        }
        return
      }
      case 'buffering':
      case 'seeking':
        if (advert === 'playing') return
        if (state === 'seeking' && seekRequest?.finished) seekRequest.subsequentSeek = true
        if (!buffering) bufferingAt = performance.now()
        buffering = true
        if (playback === 'ended') playback = 'paused'
        break
      case 'seeked': {
        if (advert === 'playing') return
        const afterAdvert = advert === 'finished'
        const deferredPause = pauseDuringAnnouncement
        // RUTUBE can announce an ad during a seek, then resume the content without an adEnd event.
        const advertEvent = finishAdvert()
        buffering = false
        positionAt = performance.now()
        if (seekRequest) {
          seekRequest.finished = true
          followSeek()
        }
        if (afterAdvert) report('resync')
        else if (advertEvent === 'seek') report('seek', true)
        if (deferredPause) changeState('pause')
        else if (!afterAdvert && advertEvent !== 'seek') report()
        return
      }
      case 'stopped':
      case 'completed':
      case 'ended':
        finishPlayback()
        return
      default:
        return
    }
    report()
  }

  function onMessage(event: MessageEvent<unknown>) {
    if (event.source !== frame.contentWindow || event.origin !== url.origin || error) return
    let message = event.data
    if (typeof message === 'string') {
      try { message = JSON.parse(message) as unknown } catch { return }
    }
    if (!message || typeof message !== 'object') return
    const { type, data } = message as { type?: string; data?: Record<string, unknown> }
    if (reuse?.previousId && data?.videoId === reuse.previousId) return
    const identifiesContent = type === 'player:init' || type === 'player:ready' || type === 'player:playOptionsLoaded'
      || ((type === 'player:currentTime' || type === 'player:canPlay') && !advert)
    if (switchingVideo) {
      if (!identifiesContent || data?.videoId !== media.id) return
      switchingVideo = false
      switchedAt = performance.now()
      window.clearTimeout(switchTimeout)
      markReady()
    }
    // RUTUBE may deliver an untagged completion from the old clip after changeVideo.
    // Keep genuine completions for short clips and seeks near the end.
    const completion = type === 'player:playComplete' || (type === 'player:changeState'
      && (data?.state === 'completed' || data?.state === 'ended' || data?.state === 'stopped'))
    if (completion && !data?.videoId && performance.now() - switchedAt < 3000
      && (duration === null || duration - currentPosition() > PLAYBACK_END_WINDOW_SECONDS)) return
    if (identifiesContent && typeof data?.videoId === 'string' && data.videoId !== media.id) {
      fail('В плеере RUTUBE открыт другой ролик. Вернитесь к видео комнаты.')
      return
    }

    switch (type) {
      case 'player:ready':
        markReady()
        break
      case 'player:durationChange':
      case 'player:playOptionsLoaded':
        if (!advert && typeof data?.duration === 'number') duration = validDuration(data.duration) ?? duration
        break
      case 'player:volumeChange':
        if (ready && typeof data?.muted === 'boolean') desiredMute = data.muted
        break
      case 'player:currentTime': {
        const time = data?.time
        if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || (playback === 'ended' && !seekRequest)) return
        const receivedAt = performance.now()
        if (advert) {
          if (advert === 'playing' || (typeof data?.videoId === 'string' && data.videoId !== media.id)) return
          const previous = advertContentTime
          advertContentTime = { time, receivedAt }
          // A single timestamp can be a paused frame or a seek. Look for an advancing content clock.
          if (!previous || time - previous.time < 0.04 || time - previous.time > (receivedAt - previous.receivedAt) / 1000 + 0.2) return
          changeState('playing', false)
          return
        }
        const elapsed = (receivedAt - reportedAt) / 1000
        const advance = reportedPosition === null ? 0 : time - reportedPosition
        const moving = advance >= 0.04 && advance <= Math.max(0.65, elapsed + 0.2)
        const previouslyMoving = reportedAt > 0 && lastAdvanceAt === reportedAt
        const nativeSeek = contentWasSeeked(time, receivedAt)
        position = reportedPosition = time
        reportedAt = receivedAt
        positionAt = receivedAt
        if (typeof data?.duration === 'number') duration = validDuration(data.duration) ?? duration
        if (playback === 'playing' && !nativeSeek && !seekRequest && duration !== null && time >= duration) {
          finishPlayback()
          return
        }
        if (nativeSeek) clearSeek()
        else followSeek(moving)
        if (moving) {
          // An advancing content clock can contradict a pause acknowledgement.
          if (pauseRequest && previouslyMoving) pauseRequest.confirmed = false
          const resumed = (playRequestedAt !== null && lastAdvanceAt >= playRequestedAt)
            || (playback === 'paused' && previouslyMoving && (pauseRequest !== null || !applyingSeek(receivedAt)))
          lastAdvanceAt = receivedAt
          buffering = false
          // Some embeds stop reporting buffer ranges once playback resumes.
          if (bufferedRanges && !bufferedRanges.some(({ start, end }) => time >= start - 0.4 && time <= end + 0.4)) {
            bufferedRanges = undefined
          }
          if (resumed) {
            // Treat an advancing clock as playback without publishing a new Play command.
            changeState('playing', false)
            return
          }
        }
        if (nativeSeek) {
          report('seek', true)
          return
        }
        break
      }
      case 'player:changeState':
        changeState(data?.state)
        return
      case 'player:buffering':
        if (!advert && Array.isArray(data?.range)) {
          bufferedRanges = data.range.filter((range): range is BufferedRange => Number.isFinite(range?.start)
            && Number.isFinite(range?.end) && range.start >= 0 && range.end > range.start)
        }
        return
      case 'player:canPlay': {
        const first = !contentReady
        if (!ready) markReady()
        contentReady = true
        buffering = false
        // A Play sent before the decoder was ready may have gone unanswered.
        if (first && autoplay && playback === 'paused') playRequestedAt = null
        if (advert === 'finished') {
          finishAdvert()
          report('resync')
          return
        }
        if (first && seekRequest) {
          report('resync')
          return
        }
        break
      }
      case 'player:playComplete':
        changeState('ended')
        return
      case 'player:adStart':
        startAdvert('playing')
        break
      case 'player:adEnd':
        endAdvert()
        break
      case 'player:adError':
        // RUTUBE can try several ad candidates before the initial content starts.
        if (!contentStarted && advert === 'pending') scheduleAdvertRecovery()
        else endAdvert()
        break
      case 'player:rollState':
        if (data?.state === 'play') startAdvert('playing')
        if (data?.state === 'complete') endAdvert()
        break
      case 'player:error':
        embedBlocked = data?.type === 'blocked_by_copyright'
        fail(embedBlocked
          ? 'Правообладатель запретил встраивать этот ролик RUTUBE.'
          : 'RUTUBE не смог открыть ролик во встроенном плеере. Проверьте ссылку или выберите другое видео.')
        return
      default:
        return
    }
    report()
  }

  const timeout = window.setTimeout(() => {
    loadWarning = 'Плеер RUTUBE пока не ответил. Можно подождать или повторить загрузку.'
    report()
  }, 18_000)
  window.addEventListener('message', onMessage, { signal: listeners.signal })
  if (reuse) {
    frame.title = media.title
    send('player:mute')
    send('player:changeVideo', { id: media.id })
    switchTimeout = window.setTimeout(() => {
      // A player that did not confirm the new video falls back to a fresh embed.
      switchingVideo = false
      frame = iframeFor(media, url)
      stage.replaceChildren(frame)
    }, 4000)
  } else stage.replaceChildren(frame)

  function release() {
    window.clearTimeout(timeout)
    window.clearTimeout(switchTimeout)
    window.clearTimeout(advertTimeout)
    clearSeek()
    listeners.abort()
  }

  return {
    read() {
      const now = performance.now()
      const mode = modeAt(now)
      return {
        ready, seekable: ready, position: currentPosition(), reportedPosition, duration, mode,
        error: error ?? loadWarning, embedBlocked, needsActivation: needsActivation(), playPending: playRequestedAt !== null,
        contentReady, contentStarted,
        muted: desiredMute,
        pauseFailed: Boolean(pauseRequest?.startedAt != null && !pauseRequest.confirmed && now - pauseRequest.startedAt >= 1200),
        seekPending: Boolean(seekRequest && (seekConfirmationTimer || now - seekRequest.sentAt < 1600)),
        seekUnconfirmed: seekRequest !== null,
        seekReverted: Boolean(seekRequest?.revertedAt != null && now - seekRequest.revertedAt >= 220
          && reportedPosition !== null && backAtPreviousPosition(seekRequest, reportedPosition, now)),
        bufferedRanges,
      }
    },
    play() {
      pauseRequest = null
      playRequestedAt ??= performance.now()
      send('player:play')
    },
    pause() {
      const now = performance.now()
      if (pauseRequest && now - pauseRequest.sentAt < 450) return
      // If the provider already paused itself, a second pause would mask a native resume.
      if (contentReady && playback === 'paused' && !buffering && !advert && playRequestedAt === null
        && (!pauseRequest || pauseRequest.confirmed)) return
      const active = playback === 'playing' || playRequestedAt !== null
      pauseRequest = { startedAt: pauseRequest?.startedAt ?? (active ? now : null), sentAt: now, confirmed: false }
      playRequestedAt = null
      send('player:pause')
    },
    seek(time) {
      playRequestedAt = null
      clearSeek()
      const sentAt = performance.now()
      seekRequest = { target: time, from: reportedPosition, sentAt, finished: false,
        wasPlaying: modeAt(sentAt) === 'playing', subsequentSeek: false, matchedAt: null, revertedAt: null }
      send('player:setCurrentTime', { time })
    },
    setMuted(value) {
      desiredMute = value
      if (ready) send(value ? 'player:mute' : 'player:unMute')
    },
    replaceVideo(next, nextReport) {
      if (!contentStarted || error || !next.embedUrl || next.provider !== 'rutube' || next.id === media.id) return null
      const nextUrl = new URL(next.embedUrl)
      if (nextUrl.origin !== url.origin || url.searchParams.has('p') || nextUrl.searchParams.has('p')) return null
      release()
      return rutubePlayer(stage, next, true, nextReport, 0, true, { iframe: frame, previousId: media.id })
    },
    destroy() {
      release()
      frame.remove()
    },
  }
}
