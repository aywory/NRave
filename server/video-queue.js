import { PLAYBACK_END_WINDOW_SECONDS, positionAt } from '../shared/playback.js'
import { VIDEO_QUEUE_LIMIT } from '../shared/video-queue.js'
import { MediaError, selectMedia, selectResumeMedia, videoTitle } from './media.js'
import { detachRoomFiles } from './room-files.js'
import { changeSource, playbackSnapshot, prepareStart, stagePlayback, startWaitingFor } from './room-state.js'

export function videoQueueSnapshot(room) {
  return { revision: room.queueRevision ?? 0, items: room.videoQueue ?? [] }
}

export async function restoreVideoQueue(entries, lookupYoutube) {
  if (!Array.isArray(entries)) return []
  const items = await Promise.all(entries.slice(0, VIDEO_QUEUE_LIMIT).map(async (entry) => {
    try {
      const selection = await selectResumeMedia({ resume: entry }, lookupYoutube, async () => videoTitle(entry?.title))
      return { id: crypto.randomUUID(), ...selection }
    } catch (error) {
      if (!(error instanceof MediaError)) throw error
      return null
    }
  }))
  return items.filter(Boolean)
}

export async function readVideoQueueAction(input, lookupYoutube) {
  const action = input?.action
  if (action === 'add' || action === 'select') {
    const selection = await selectMedia({ url: input.url }, lookupYoutube)
    return { action, url: input.url.trim(), item: { id: crypto.randomUUID(), ...selection } }
  }
  if ((action === 'play' || action === 'remove') && typeof input.id === 'string' && /^[a-f0-9-]{36}$/.test(input.id)) {
    return { action, id: input.id }
  }
  throw new MediaError('Действие с очередью недоступно.', 400)
}

function queueChanged(room) {
  room.queueRevision = (room.queueRevision ?? 0) + 1
}

function openVideo(room, selection, now, autoplay) {
  const files = detachRoomFiles(room)
  changeSource(room, selection, now)
  if (autoplay) {
    prepareStart(room, room.active.position, room.active.revision, now)
    if (!room.peers.guest) startWaitingFor(room, 'guest', false)
  }
  return { changed: true, sourceChanged: true, files }
}

function playQueuedVideo(room, index, now, directRutubeLead) {
  const [item] = room.videoQueue.splice(index, 1)
  queueChanged(room)
  const direct = directRutubeLead !== undefined && item.media.provider === 'rutube'
  const result = openVideo(room, item, now, !direct)
  if (direct) stagePlayback(room, 'play', undefined, undefined, now, directRutubeLead)
  return result
}

function platformPlacement(room, now) {
  if (room.start || room.upload) return 'queued'
  const { active, pending } = playbackSnapshot(room, now)
  const state = pending.at(-1) ?? active
  const { duration, provider } = room.media
  if (room.endedRevision === state.revision || (duration !== null && positionAt(state, now, duration) >= duration)) return 'started'
  if (provider === 'demo' && !state.playing && state.position === 0) return 'opened'
  return 'queued'
}

export function applyVideoQueueAction(room, command, now, lead) {
  const items = room.videoQueue ??= []
  if (command.action === 'add' || command.action === 'select') {
    const placement = command.action === 'select' ? platformPlacement(room, now) : 'queued'
    let result = { changed: true }
    if (placement === 'queued') {
      if (items.length >= VIDEO_QUEUE_LIMIT) throw new MediaError(`В очереди помещается до ${VIDEO_QUEUE_LIMIT} видео.`, 409)
      items.push(command.item)
      queueChanged(room)
    } else {
      room.sourceRequest += 1
      result = openVideo(room, command.item, now, placement === 'started')
    }
    const suggestionChanged = room.suggestion?.url === command.url
    if (suggestionChanged) room.suggestion = null
    return { ...result, suggestionChanged, placement: command.action === 'select' ? placement : undefined }
  }
  const index = items.findIndex((item) => item.id === command.id)
  if (index < 0) throw new MediaError('Этого видео уже нет в очереди.', 409)
  if (command.action === 'remove') {
    items.splice(index, 1)
    queueChanged(room)
    return { changed: true }
  }
  room.sourceRequest += 1
  return playQueuedVideo(room, index, now, lead)
}

export function advanceVideoQueue(room, observedRevision, now, observedPosition) {
  if (room.start || room.upload) return
  playbackSnapshot(room, now)
  const { duration, provider } = room.media
  if (duration === null) return
  const state = room.pending.at(-1) ?? room.active
  if (room.endedRevision === state.revision) return
  const atEnd = duration - positionAt(state, now, duration) <= PLAYBACK_END_WINDOW_SECONDS
  const reportedEnd = provider === 'rutube' && Number.isFinite(observedPosition)
    && Math.abs(duration - observedPosition) <= PLAYBACK_END_WINDOW_SECONDS
  // RUTUBE can send a final pause before notifying the controller that the clip ended.
  const finalPause = reportedEnd && atEnd && !state.playing && state.action === 'pause'
    && (observedRevision === state.revision || observedRevision === state.revision - 1)
  const playingAtEnd = !room.pending.length && state.revision === observedRevision && state.playing && (atEnd || reportedEnd)
  if (!finalPause && !playingAtEnd) return
  if (room.videoQueue?.length) return playQueuedVideo(room, 0, now)
  if (provider === 'rutube') {
    room.pending = []
    room.active = { revision: state.revision + 1, position: duration, effectiveAt: now, playing: false, action: 'pause' }
    room.endedRevision = room.active.revision
    return { changed: true, playbackChanged: true }
  }
  room.endedRevision = state.revision
  return { changed: true }
}
