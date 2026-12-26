import { attachmentLabel, isCatalogGif } from '../shared/chat-media.js'
import { CHAT_HISTORY, CHAT_LIMIT, CHAT_REACTIONS, CHAT_TYPING_LIFETIME, chatExcerpt, normalizeNickname } from '../shared/chat.js'
import { clampPosition, DEMO_MEDIA, MAX_DURATION, positionAt, shouldWaitForIssue } from '../shared/playback.js'
import { DEFAULT_PROFILE_COLOR, normalizeProfileStyle } from '../shared/room-profile.js'

export const ROOM_LIFETIME = 24 * 60 * 60 * 1000
export const INVITE_LIFETIME = 30 * 60 * 1000
export const CONTROLLER_GRACE = 10_000
export const ROOM_CREATION_LIMIT = 64 * 1024
const ROOM_GUEST_LIMIT = 7
export const ROOM_FULL = { error: `В комнате уже ${ROOM_GUEST_LIMIT + 1} участников.` }
export const INVITE_REQUIRED = { error: 'Попросите ведущего прислать действующее приглашение.' }
const START_TIMEOUT = 14_000
const RUTUBE_START_TIMEOUT = 38_000
export const COOKIE_NAME = 'nrave_session'
export const ROOM_ROUTE = /^\/api\/rooms\/([A-Za-z0-9_-]{16})\/(join|invite|video-access|release|close|source|suggestion|queue|socket)$/
export const INACTIVE_TAB = { error: 'Комната открыта в другой вкладке. Нажмите «Смотреть здесь», чтобы продолжить.' }
export const SEAT_UNAVAILABLE = { error: 'Освободить можно только место отключившегося гостя.' }
const DEFAULT_CONTROL = { role: 'host', version: 0 }

export function sessionCookie(cookies = '') {
  return cookies.match(/(?:^|;\s*)nrave_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1] ?? null
}

function guestSessions(room) {
  // Existing Worker rooms can still store their first guest in the old field.
  return room.guests ?? (room.guest ? { guest: room.guest } : {})
}

export function roleOf(room, session) {
  if (!session) return null
  if (room.host === session) return 'host'
  return Object.entries(guestSessions(room)).find(([, member]) => member === session)?.[0] ?? null
}

export function hasGuestSpace(room) {
  return Object.keys(guestSessions(room)).length < ROOM_GUEST_LIMIT
}

export function activeConnection(room, role, id) {
  if (!role || !id) return false
  return room.peers[role]?.id === id || (role === 'host' && room.creationId === id)
}

// A delayed automatic retry must not displace a tab opened after the HTTP join.
// The WebSocket subprotocol carries a public marker, never the HTTP connection credential.
export function canOpenSocket(room, role, protocol) {
  if (!protocol) return true
  if (!/^nrave\.resume\.[a-f0-9-]{36}$/.test(protocol)) return false
  const current = room.peers[role]
  return !current || protocol === 'nrave.resume.' + current.tabId
}

export function suggestionFor(room, role) {
  return role === 'host' ? room.suggestion : null
}

export function setVideoAccess(room, input) {
  const role = input?.role
  if (typeof role !== 'string' || !Object.hasOwn(guestSessions(room), role) || typeof input.allowed !== 'boolean') return false
  room.videoEditors = (room.videoEditors ?? []).filter((editor) => editor !== role)
  if (input.allowed) room.videoEditors.push(role)
  return true
}

export function canEditVideo(room, role, operation) {
  return role === 'host' || (operation === 'source' || operation === 'queue')
    && Boolean(role && room.videoEditors?.includes(role) && Object.hasOwn(guestSessions(room), role))
}

export function releaseSeat(room, role) {
  const guests = guestSessions(room)
  if (typeof role !== 'string' || !Object.hasOwn(guests, role) || room.peers[role]) return false
  room.guestSequence ??= Object.keys(guests).length
  room.guests = guests
  delete room.guest
  if (room.videoEditors) setVideoAccess(room, { role, allowed: false })
  delete guests[role]
  delete room.peers[role]
  room.invite = null
  if (room.waitingFor === role) room.waitingFor = null
  if (room.control?.role === role) {
    room.control = { role: 'host', version: room.control.version + 1 }
    room.pauseAt = null
  }
  if (room.profileStyles?.[role]) {
    delete room.profileStyles[role]
    room.profileRevision = (room.profileRevision ?? 0) + 1
  }
  delete room.chat.recent[role]
  if (room.nicknames?.[role] && !room.chat.messages.some((entry) => entry.role === role)) delete room.nicknames[role]
  return true
}

export function manageInvite(room, now, revoke, previousHash, nextHash) {
  if (revoke) {
    room.invite = null
    return { revoked: true }
  }
  if (!hasGuestSpace(room)) return null
  if (previousHash && room.invite?.hash === previousHash && room.invite.expiresAt > now) {
    return { reused: true, expiresAt: room.invite.expiresAt }
  }
  room.invite = { hash: nextHash, expiresAt: now + INVITE_LIFETIME }
  return { expiresAt: room.invite.expiresAt }
}

export function joinRoom(room, session, inviteHash, now) {
  const existing = roleOf(room, session)
  if (existing) return { role: existing }
  if (!session || !inviteHash || inviteHash !== room.invite?.hash) return { status: 403, body: INVITE_REQUIRED }
  if (room.invite.expiresAt <= now) return { status: 410, body: { error: 'Ссылка устарела. Попросите ведущего создать новую.' } }

  const guests = guestSessions(room)
  const count = Object.keys(guests).length
  if (count >= ROOM_GUEST_LIMIT) return { status: 409, body: ROOM_FULL }
  // Never assign a previous author's identity to a new guest, even after a seat is released.
  room.guestSequence = (room.guestSequence ?? count) + 1
  const role = room.guestSequence === 1 ? 'guest' : `guest-${room.guestSequence}`
  room.guests = { ...guests, [role]: session }
  return { role, joined: true }
}

export function newRoom(id, host, now, wallTime = now) {
  return {
    id, host, guests: {}, invite: null, expiresAt: wallTime + ROOM_LIFETIME,
    media: DEMO_MEDIA, mediaVersion: 0, sourceRequest: 0, suggestion: null, videoQueue: [], queueRevision: 0,
    upload: null, file: null, creationId: crypto.randomUUID(),
    chat: emptyChat(0), start: null, startError: null, startSequence: 0, waitingFor: null,
    control: { ...DEFAULT_CONTROL },
    active: { revision: 0, playing: false, position: 0, effectiveAt: now, action: 'pause' },
    pending: [], peers: { host: null },
  }
}

function typingTimeLeft(peer, epoch, now) {
  return peer?.typing?.epoch === epoch ? Math.max(0, peer.typing.until - now) : 0
}

// The browser can drop a hidden tab's socket. Keep its last visibility for the current controller only.
export function peerHidden(room, role) {
  const peer = room.peers[role]
  if (peer) return Boolean(peer.hidden)
  const control = room.control ?? DEFAULT_CONTROL
  return role === control.role && room.suspendedControlVersion === control.version
}

export function disconnectPlaybackPeer(room, role) {
  const control = room.control ?? DEFAULT_CONTROL
  const controls = role === control.role
  const hidden = room.peers[role]?.hidden
  room.peers[role] = null
  const watching = Object.values(room.peers).some((peer) => peer && !peer.hidden)
  const pause = controls
    ? !(hidden && watching)
    : !watching && !room.peers[control.role] && room.suspendedControlVersion === control.version
  if (pause) delete room.suspendedControlVersion
  else if (controls) room.suspendedControlVersion = control.version

  let timelineChanged = Boolean(room.waitingFor && (controls || room.waitingFor === role))
  if (timelineChanged) room.waitingFor = null
  if (room.start && pause) {
    clearStart(room)
    timelineChanged = true
  } else if (removeFromStart(room, role)) timelineChanged = true
  return { pause, timelineChanged }
}

export function presence(room, now = Date.now()) {
  const epoch = room.chat.epoch
  const member = (role) => {
    const peer = room.peers[role]
    return {
      role, videoAccess: room.videoEditors?.includes(role) || undefined, online: Boolean(peer), ready: peer?.ready ?? false, typingFor: typingTimeLeft(peer, epoch, now),
      issue: peer?.issue ?? null, issueFor: peer?.issue ? Math.max(0, now - peer.issueSince) : 0,
      position: peer?.position ?? null, nickname: room.nicknames?.[role] ?? '',
      hidden: peerHidden(room, role) || undefined, rutubePrimed: peer?.rutubePrimed || undefined,
    }
  }
  const members = ['host', ...Object.keys(guestSessions(room))].map(member)
  return {
    type: 'presence',
    members,
    host: members[0], guest: members[1] ?? member('guest'), guestJoined: members.length > 1,
    canInvite: hasGuestSpace(room),
    inviteActive: Boolean(room.invite && room.invite.expiresAt > now),
    formerNames: room.nicknames && Object.fromEntries(Object.entries(room.nicknames)
      .filter(([role]) => role !== 'host' && !Object.hasOwn(guestSessions(room), role))),
    guestEpoch: epoch,
    mediaVersion: room.mediaVersion,
  }
}

export function updateNickname(room, role, value) {
  if (typeof value !== 'string') return false
  const nickname = normalizeNickname(value)
  if (nickname === (room.nicknames?.[role] ?? '')) return false
  room.nicknames ??= {}
  if (nickname) room.nicknames[role] = nickname
  else delete room.nicknames[role]
  return true
}

export function updateRoomProfile(room, role, profile) {
  if (typeof profile?.nickname !== 'string') return false
  const style = normalizeProfileStyle(profile)
  const previous = room.profileStyles?.[role]
  const styleChanged = (previous?.color ?? DEFAULT_PROFILE_COLOR) !== style.color || (previous?.avatar ?? '') !== style.avatar
  if (styleChanged) {
    room.profileStyles ??= {}
    if (style.color === DEFAULT_PROFILE_COLOR && !style.avatar) delete room.profileStyles[role]
    else room.profileStyles[role] = style
    room.profileRevision = (room.profileRevision ?? 0) + 1
  }
  return updateNickname(room, role, profile.nickname) || styleChanged
}

export function roomProfiles(room) {
  return { type: 'chat-profiles', styles: room.profileStyles ?? {} }
}

export function playbackSnapshot(room, now) {
  while (room.pending.length && room.pending[0].effectiveAt <= now) {
    room.active = room.pending.shift()
  }
  return {
    type: 'timeline', media: room.media, mediaVersion: room.mediaVersion,
    active: room.active, pending: room.pending,
    start: room.start && { id: room.start.id, position: room.start.position, waiting: room.start.waiting },
    rutubeFirstPlay: room.media.provider === 'rutube' && room.rutubeStartedVersion !== room.mediaVersion,
    startError: room.startError, control: room.control ?? DEFAULT_CONTROL, waitingFor: room.waitingFor ?? null,
  }
}

export function controlsPlayback(room, role, version = 0) {
  const control = room.control ?? DEFAULT_CONTROL
  return role === control.role && version === control.version
}

export function setPlaybackController(room, role, version, guestEpoch, now) {
  const current = room.control ?? DEFAULT_CONTROL
  if (version !== current.version || role === current.role) return false
  if (role !== 'host' && (typeof role !== 'string' || !Object.hasOwn(room.peers, role)
    || !room.peers[role] || guestEpoch !== room.chat.epoch)) return false
  room.control = { role, version: current.version + 1 }
  if (peerHidden(room, role)) advanceHiddenPlayback(room, now)
  return true
}

export function updatePlayerReadiness(peer, { ready, issue, position, rutubePrimed }, now) {
  if (typeof ready !== 'boolean') return false
  const nextIssue = !ready && (issue === 'ad' || issue === 'loading' || issue === 'error') ? issue : null
  const nextPosition = Number.isSafeInteger(position) && position >= 0 && position <= MAX_DURATION ? position : null
  const primed = ready && rutubePrimed === true
  if (peer.ready === ready && Boolean(peer.rutubePrimed) === primed
    && (peer.issue ?? null) === nextIssue && (peer.position ?? null) === nextPosition) return false
  if (peer.issue !== nextIssue) peer.issueSince = now
  peer.issue = nextIssue
  peer.ready = ready
  peer.position = nextPosition
  peer.rutubePrimed = primed
  return true
}

export function observeRutubePlayback(room, role, sample, now) {
  if (room.media.provider !== 'rutube' || !sample || !controlsPlayback(room, role, sample.controlVersion)
    || !Number.isFinite(sample.position) || sample.position < 0 || sample.position > MAX_DURATION
    || typeof sample.moving !== 'boolean') return false
  playbackSnapshot(room, now)
  const state = room.active
  const peer = room.peers[role]
  if (!peer || room.pending.length || sample.revision !== state.revision || (sample.moving && !state.playing)) return false

  const duration = room.media.duration
  const position = clampPosition(sample.position, duration)
  const observedAt = Math.max(state.effectiveAt, now - Math.min(peer.rtt ?? 0, 650) / 2)
  const gap = Math.abs(positionAt(state, observedAt, duration) - position)
  if (state.advancing === sample.moving && gap < 0.15) return false

  const previous = peer.rutubeSample
  peer.rutubeSample = { position, at: now, revision: sample.revision, controlVersion: sample.controlVersion }
  // Confirm a discontinuity before replacing the room clock with a potentially stale iframe reading.
  const elapsed = previous ? (now - previous.at) / 1000 : Infinity
  const advance = previous ? position - previous.position : Infinity
  if (gap > 3 && !(previous?.revision === sample.revision && previous.controlVersion === sample.controlVersion
    && elapsed <= 3 && advance >= -0.35 && advance <= elapsed + 0.5)) return true

  room.active = { ...state, position, effectiveAt: observedAt, advancing: sample.moving }
  return true
}

export function waitForPeer(room, role, now, lead, wallTime = now) {
  if (room.waitingFor || room.start || !room.peers[role]?.ready) return false
  const peer = Object.entries(room.peers).find(([member, state]) => member !== role && state
    && shouldWaitForIssue(state.issue, wallTime - state.issueSince))
  if (!peer) return false
  playbackSnapshot(room, now)
  const latest = room.pending.at(-1) ?? room.active
  if (!latest.playing || positionAt(latest, Math.max(now, latest.effectiveAt), room.media.duration) >= (room.media.duration ?? Infinity)) return false
  room.waitingFor = peer[0]
  stagePlayback(room, 'pause', undefined, undefined, now, lead)
  return true
}

export function canStartPlayback(room) {
  const controller = room.control?.role ?? 'host'
  return !room.start && (!room.waitingFor || Boolean(room.peers[controller]?.ready && room.peers[room.waitingFor]?.ready))
}

export function skipWait(room, role, message) {
  if (!controlsPlayback(room, role, message.controlVersion)) return false
  if (room.start && message.startId === room.start.id) {
    room.start.waiting = []
    return true
  }
  if (!room.waitingFor || message.waitingFor !== room.waitingFor
    || message.observedRevision !== (room.pending.at(-1) ?? room.active).revision) return false
  room.waitingFor = null
  return true
}

export function clearStart(room, error = null) {
  clearTimeout(room.start?.timer)
  room.start = null
  room.startError = error
}

export function stagePlayback(room, action, requestedPosition, observedRevision, now, lead) {
  playbackSnapshot(room, now)
  delete room.deferredEnd
  const previous = room.pending.at(-1) ?? room.active
  const effectiveAt = Math.max(now + lead, previous.effectiveAt + 1)
  const duration = room.media.duration
  const previousPosition = positionAt(previous, effectiveAt, duration)
  const wasPlaying = previous.playing && (duration === null || previousPosition < duration)
  const playing = action === 'seek' ? wasPlaying : action === 'play'
  const useObservedPosition = Number.isFinite(requestedPosition) && observedRevision === previous.revision
  let position = action === 'seek' || useObservedPosition ? clampPosition(requestedPosition, duration) : previousPosition
  if (action === 'play') {
    room.waitingFor = null
    if (duration !== null && position >= duration) position = 0
  }

  const state = { revision: previous.revision + 1, playing, position, effectiveAt, action }
  if (action === 'play' && room.media.provider === 'rutube' && room.rutubeStartedVersion !== room.mediaVersion) {
    room.rutubeStartedVersion = room.mediaVersion
    // A hidden controller cannot confirm the first frame. Keep time on the server until it returns.
    state.advancing = peerHidden(room, room.control?.role ?? 'host')
  }
  room.pending.push(state)
}

export function prepareStart(room, position, observedRevision, now) {
  if (room.start) return null
  playbackSnapshot(room, now)
  const state = room.pending.at(-1) ?? room.active
  const duration = room.media.duration
  const projected = positionAt(state, now, duration)
  if (state.playing && (duration === null || projected < duration)) return null
  const wanted = Number.isFinite(position) && state.revision === observedRevision ? clampPosition(position, duration) : projected
  room.waitingFor = null
  room.startError = null
  room.start = {
    id: ++room.startSequence,
    requestedAt: now,
    position: duration !== null && wanted >= duration ? 0 : wanted,
    waiting: Object.keys(room.peers).filter((role) => room.peers[role] && !room.peers[role].hidden),
    expiresAt: now + (room.media.provider === 'rutube' ? RUTUBE_START_TIMEOUT : START_TIMEOUT),
  }
  return room.start
}

export function removeFromStart(room, role) {
  if (!room.start?.waiting.includes(role)) return false
  room.start.waiting = room.start.waiting.filter((member) => member !== role)
  return true
}

function advanceHiddenPlayback(room, now) {
  const latest = room.pending.at(-1) ?? room.active
  if (!latest.playing || latest.advancing !== false) return false
  latest.advancing = true
  latest.effectiveAt = Math.max(latest.effectiveAt, now)
  return true
}

export function updatePeerVisibility(room, role, hidden, now) {
  const peer = room.peers[role]
  if (!peer || Boolean(peer.hidden) === hidden) return null
  peer.hidden = hidden
  // A returning player catches up with the timeline without delaying an ongoing start.
  if (!hidden) return { timelineChanged: false }

  updatePlayerReadiness(peer, { ready: false }, now)
  let timelineChanged = removeFromStart(room, role)
  if (room.waitingFor === role) {
    room.waitingFor = null
    timelineChanged = true
  }
  if (role === (room.control?.role ?? 'host') && advanceHiddenPlayback(room, now)) timelineChanged = true
  return { timelineChanged }
}

export const START_ERROR = 'Один из плееров ещё загружается. Дождитесь готовности и нажмите воспроизведение снова.'

export function changeSource(room, { media, position }, now) {
  clearStart(room)
  delete room.deferredEnd
  room.waitingFor = null
  const revision = (room.pending.at(-1) ?? room.active).revision + 1
  room.mediaVersion += 1
  room.media = media
  room.pending = []
  room.active = { revision, playing: false, position: clampPosition(position, media.duration), effectiveAt: now, action: 'pause' }
  for (const peer of Object.values(room.peers)) {
    if (peer) updatePlayerReadiness(peer, { ready: false }, now)
  }
}

export function detachRoomFiles(room) {
  if (!room.upload && !room.file) return null
  const files = { upload: room.upload, file: room.file }
  room.upload = null
  room.file = null
  return files
}

export function emptyChat(epoch) {
  return { epoch, messages: [], sequence: 0, reactionRevision: 0, recent: {} }
}

export function chatSnapshot(room) {
  return { epoch: room.chat.epoch, messages: room.chat.messages, reactionRevision: room.chat.reactionRevision ?? 0 }
}

export function chatUpdatesSince(room, cursor) {
  const { chat } = room
  const firstSequence = chat.messages[0]?.sequence ?? chat.sequence + 1
  const reactionsChanged = cursor?.reactionRevision !== undefined && cursor.reactionRevision !== (chat.reactionRevision ?? 0)
  if (cursor?.epoch !== chat.epoch || !Number.isSafeInteger(cursor.sequence)
    || cursor.sequence < firstSequence - 1 || cursor.sequence > chat.sequence || reactionsChanged) {
    return [{ type: 'chat-snapshot', chat: chatSnapshot(room) }]
  }
  return chat.messages.filter((entry) => entry.sequence > cursor.sequence)
    .map((entry) => ({ type: 'chat-entry', epoch: chat.epoch, entry }))
}

export function updateChatReaction(room, role, { epoch, sequence, reaction }) {
  const { chat } = room
  if (epoch !== chat.epoch || !Number.isSafeInteger(sequence)
    || (reaction !== null && !CHAT_REACTIONS.some(({ id }) => id === reaction))) return null

  const entry = chat.messages.find((message) => message.sequence === sequence)
  if (!entry || (entry.reactions?.[role] ?? null) === reaction) return null
  const reactions = { ...entry.reactions }
  if (reaction === null) delete reactions[role]
  else reactions[role] = reaction
  entry.reactions = reactions
  chat.reactionRevision = (chat.reactionRevision ?? 0) + 1
  return { type: 'chat-reaction', epoch, sequence, reactions, reactionRevision: chat.reactionRevision }
}

export function updateChatTyping(room, role, { epoch, typing }, now) {
  const peer = room.peers[role]
  if (!peer || epoch !== room.chat.epoch || typeof typing !== 'boolean') return false
  const remaining = typingTimeLeft(peer, epoch, now)
  if (typing) {
    if (remaining > CHAT_TYPING_LIFETIME - 450) return false
    peer.typing = { epoch, until: now + CHAT_TYPING_LIFETIME }
  } else {
    if (!remaining) return false
    delete peer.typing
  }
  return true
}

export function addChatMessage(room, role, message, now, resolveFiles) {
  const { id, epoch, replyTo } = message
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return null
  const text = typeof message.text === 'string' ? message.text.trim() : ''
  if (epoch !== room.chat.epoch || text.length > CHAT_LIMIT) {
    const error = epoch !== room.chat.epoch ? 'Чат обновился. Напишите сообщение ещё раз.' : `Сообщение может содержать до ${CHAT_LIMIT} символов.`
    return { response: { type: 'chat-error', id, error } }
  }

  const existing = room.chat.messages.find((entry) => entry.role === role && entry.id === id)
  if (existing) return { response: { type: 'chat-entry', epoch, entry: existing } }
  let attachments
  if (message.gif !== undefined) {
    if (message.files !== undefined || !isCatalogGif(message.gif)) return { response: { type: 'chat-error', id, error: 'GIF недоступна.' } }
    attachments = [{kind: message.gif.kind, id: message.gif.id}]
  } else if (message.files !== undefined) {
    attachments = resolveFiles?.(room, role, message.files)
    if (!attachments) return { response: { type: 'chat-error', id, error: 'Срок загрузки истёк. Отправьте ещё раз.', expired: true } }
  }
  if (!text && !attachments) return { response: { type: 'chat-error', id, error: 'Пустое сообщение.' } }
  let reply
  if (replyTo !== undefined) {
    const original = Number.isSafeInteger(replyTo) && room.chat.messages.find((entry) => entry.sequence === replyTo)
    if (!original) return { response: { type: 'chat-error', id, error: 'Сообщение недоступно. Уберите цитату и повторите отправку.' } }
    reply = { sequence: original.sequence, role: original.role, text: chatExcerpt(original.text || attachmentLabel(original.attachments)) }
  }
  const recent = (room.chat.recent[role] ?? []).filter((time) => now - time < 4000)
  if (recent.length >= 5) return { response: { type: 'chat-error', id, error: 'Подождите секунду перед отправкой.' } }
  room.chat.recent[role] = [...recent, now]
  const entry = { id, sequence: ++room.chat.sequence, role, text, sentAt: now, ...(attachments && {attachments}), ...(reply && { reply }) }
  let evicted
  room.chat.messages.push(entry)
  if (room.chat.messages.length > CHAT_HISTORY) {
    const removed = room.chat.messages.shift()
    evicted = removed.attachments
    if (removed.role !== 'host' && !guestSessions(room)[removed.role] && !room.chat.messages.some((item) => item.role === removed.role)) {
      delete room.nicknames?.[removed.role]
    }
  }
  const typingChanged = updateChatTyping(room, role, { epoch, typing: false }, now)
  return { update: { type: 'chat-entry', epoch, entry }, typingChanged, ...(evicted && {evicted}) }
}
