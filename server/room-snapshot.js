import { restoreHostControl } from './room-state.js'
import { isStoredImage, isCatalogGif, MAX_ATTACHMENTS } from '../shared/chat-media.js'
import { CHAT_HISTORY, CHAT_LIMIT } from '../shared/chat.js'
import { parseMediaLink } from '../shared/media-links.js'
import { MAX_DURATION, positionAt } from '../shared/playback.js'
import { MAX_UPLOAD_BYTES } from '../shared/uploads.js'
import { VIDEO_QUEUE_LIMIT } from '../shared/video-queue.js'

// Keep the same allowlist on write and read. Sockets, timers, tab credentials and pending uploads never survive a restart.
function persisted(room, active) {
  return {
    id: room.id, host: room.host, guests: room.guests, guestSequence: room.guestSequence, expiresAt: room.expiresAt,
    videoEditors: room.videoEditors, invite: room.invite, control: room.control, nicknames: room.nicknames, profileStyles: room.profileStyles,
    profileRevision: room.profileRevision, chat: { ...room.chat, recent: {} },
    media: room.media, mediaVersion: room.mediaVersion, file: room.file, active, suggestion: room.suggestion,
    videoQueue: room.videoQueue, queueRevision: room.queueRevision, startSequence: room.startSequence,
  }
}

export function serialize(room, now) {
  const latest = room.pending.at(-1) ?? room.active
  const position = positionAt(latest, Math.max(now, latest.effectiveAt), room.media.duration)
  const active = { revision: latest.revision, playing: false, action: 'pause', position, effectiveAt: latest.effectiveAt }
  return JSON.stringify(persisted(room, active))
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => typeof value === 'string' && value.length > 0
const counter = (value) => Number.isSafeInteger(value) && value >= 0
const position = (value) => Number.isFinite(value) && value >= 0 && value <= MAX_DURATION
const role = (value) => typeof value === 'string' && /^(host|guest|guest-[1-9]\d*)$/.test(value)
const link = (value) => typeof value === 'string' && /^https:\/\//i.test(value) && URL.canParse(value)

function validMedia(media, file, id) {
  if (!text(media?.title) || !(media.duration === null || (position(media.duration) && media.duration > 0))) return false
  if (file) {
    return media.provider === 'file' && media.fileSize === file.size && media.url === '/api/rooms/' + id + '/file/' + file.id
  }
  if (media.provider === 'demo') return media.url === '/demo.webm'
  if (!link(media.url)) return false
  if (media.provider === 'file') return true
  if (!text(media.id) || !['youtube', 'vk', 'rutube'].includes(media.provider)) return false
  try {
    const { media: parsed } = parseMediaLink(media.provider === 'youtube' ? media.url : media.embedUrl)
    return parsed.provider === media.provider && parsed.id === media.id
  } catch { return false }
}

function validFile(file, room) {
  const prefix = 'room-video/' + room.expiresAt + '/' + room.id + '/'
  return record(file) && text(file.id) && /^[a-f0-9]{32}$/.test(file.id)
    && counter(file.size) && file.size > 0 && file.size <= MAX_UPLOAD_BYTES
    && (file.type === 'video/webm' || file.type === 'video/mp4')
    && text(file.key) && file.key.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(file.key.slice(prefix.length))
}

function validChat(chat) {
  if (!counter(chat?.epoch) || !counter(chat.sequence) || !counter(chat.reactionRevision ?? 0)
      || !Array.isArray(chat.messages) || chat.messages.length !== Math.min(CHAT_HISTORY, chat.sequence)) return false
  return chat.messages.every((entry, index) => text(entry?.id) && role(entry.role) && typeof entry.text === 'string'
    && (entry.text.length || entry.attachments?.length)
    && (entry.attachments === undefined || (Array.isArray(entry.attachments) && entry.attachments.length > 0
      && entry.attachments.length <= MAX_ATTACHMENTS && entry.attachments.every(item => isStoredImage(item) || isCatalogGif(item))))
    && entry.text.length <= CHAT_LIMIT && entry.sequence === chat.sequence - chat.messages.length + index + 1
    && (!entry.reply || (role(entry.reply.role) && text(entry.reply.text) && counter(entry.reply.sequence)))
    && (!entry.reactions || record(entry.reactions)))
}

function validMembers(room) {
  if (!text(room.host) || !record(room.guests) || !counter(room.guestSequence ?? 0)
      || !counter(room.control?.version) || !role(room.control.role)
      || (room.control.role !== 'host' && !Object.hasOwn(room.guests, room.control.role))) return false
  if (room.invite && (!text(room.invite.hash) || !counter(room.invite.expiresAt))) return false
  if (room.nicknames && (!record(room.nicknames) || !Object.values(room.nicknames).every(text))) return false
  if (room.profileStyles && (!record(room.profileStyles) || !Object.values(room.profileStyles).every(record))) return false
  if (room.videoEditors !== undefined && (!Array.isArray(room.videoEditors)
    || !room.videoEditors.every((key) => typeof key === 'string' && Object.hasOwn(room.guests, key)))) return false
  return Object.entries(room.guests).every(([name, session]) => role(name) && name !== 'host' && text(session))
}

export function restoreSnapshot(data, id) {
  if (data?.id !== id || !counter(data.expiresAt) || !validMembers(data) || !validChat(data.chat)
      || !counter(data.mediaVersion) || !counter(data.queueRevision) || !counter(data.startSequence)
      || !counter(data.active?.revision) || data.active.playing !== false || data.active.action !== 'pause'
      || data.active.advancing || !position(data.active.position)
      || !Number.isFinite(data.active.effectiveAt) || (data.file != null && !validFile(data.file, data))
      || !validMedia(data.media, data.file, id)
      || (data.suggestion && (!link(data.suggestion.url) || !text(data.suggestion.title)))
      || !Array.isArray(data.videoQueue) || data.videoQueue.length > VIDEO_QUEUE_LIMIT
      || !data.videoQueue.every((item) => text(item?.id) && position(item.position)
        && (item.file == null || validFile(item.file, data)) && validMedia(item.media, item.file, id))) return null
  return restoreHostControl({
    ...persisted(data, data.active),
    peers: { host: null }, pending: [], start: null, startError: null, waitingFor: null, sourceRequest: 0, upload: null,
  })
}
