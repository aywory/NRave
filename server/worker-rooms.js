import { ROOM_FILES_LIMIT } from '../shared/uploads.js'
import { createRoomLimiter, REQUEST_LIMITED } from './room-limits.js'
import { saveableQueue } from '../shared/video-queue.js'
import { createVideoTitleLookup, MediaError, parseMediaLink, resolveVideoTitles, selectMedia, selectResumeMedia, youtubeMetadataLookup } from './media.js'
import { ROOM_MESSAGE_LIMIT, checkControlCommand, checkPlaybackMessage, parseRoomCommand, roomMessageTooLarge } from './room-commands.js'
import { ROOM_FILE_ROUTE, createRoomFileHandler, discardRoomFiles, sweepExpiredFiles } from './room-files.js'
import { advanceVideoQueue, applyVideoQueueAction, applyVideoTitles, readVideoQueueAction, restoreVideoQueue, videoQueueSnapshot } from './video-queue.js'
import {
  CONTROLLER_GRACE, COOKIE_NAME, INACTIVE_TAB, INVITE_REQUIRED, ROOM_CREATION_LIMIT, ROOM_FULL, ROOM_ROUTE, SEAT_UNAVAILABLE, START_ERROR,
  activeConnection, canEditVideo, setVideoAccess, canOpenSocket, detachRoomFiles, disconnectPlaybackPeer, manageInvite, releaseSeat, skipWait, suggestionFor,
  addChatMessage, changeSource, chatUpdatesSince, clearStart, joinRoom, newRoom,
  playbackSnapshot, prepareStart, presence, removeFromStart, roleOf, roomProfiles, sessionCookie, setPlaybackController, stagePlayback,
  observeRutubePlayback, updateChatReaction, updateChatTyping, updateNickname, updatePeerVisibility, updatePlayerReadiness, updateRoomProfile, waitForPeer,
} from './room-state.js'

const POLL_INTERVAL = 240
const allowRequest = createRoomLimiter()
const PEER_LEASE = 25_000
const LEASE_REFRESH = 8000
const ROOM_ENDED = { error: 'Комната закрыта или срок её жизни истёк.' }
const HOST_ONLY = { error: 'Этим действием управляет ведущий.' }
const { handle: handleRoomFiles } = createRoomFileHandler()
const lookupVideoTitle = createVideoTitleLookup()

function json(status, body, headers) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } })
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function token(size) {
  return base64url(crypto.getRandomValues(new Uint8Array(size)))
}

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return base64url(new Uint8Array(bytes))
}

async function readJson(request, limit = ROOM_MESSAGE_LIMIT) {
  if (!request.body) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    const data = JSON.parse(text + decoder.decode())
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

function leadTime(room) {
  const rtt = Math.max(0, ...Object.values(room.peers).map((peer) => peer?.rtt ?? 0))
  // Leave time for the database write and for the next participant poll.
  return Math.min(1300, Math.max(820, POLL_INTERVAL + rtt + 420))
}

function finishStart(room, now) {
  const start = room.start
  if (!start || start.waiting.length > 0) return
  playbackSnapshot(room, now)
  const revision = (room.pending.at(-1) ?? room.active).revision
  clearStart(room)
  stagePlayback(room, 'play', start.position, revision, now, leadTime(room))
}

function disconnectPeer(room, role, now) {
  if (disconnectPlaybackPeer(room, role).pause) room.pauseAt = now + CONTROLLER_GRACE
  else finishStart(room, now)
}

function nextRoomUpdate(room) {
  return Math.min(room.expiresAt, room.pauseAt ?? Infinity, room.start?.expiresAt ?? Infinity,
    ...Object.values(room.peers).map((peer) => peer?.expiresAt ?? Infinity))
}

function expireRoomState(room, now) {
  let changed = false
  for (const [role, peer] of Object.entries(room.peers)) {
    const expiredAt = peer?.expiresAt
    if (expiredAt <= now) {
      disconnectPeer(room, role, expiredAt)
      changed = true
    }
  }
  if (room.pauseAt != null && room.pauseAt <= now) {
    const previous = room.pending.at(-1) ?? room.active
    if (previous.playing && !room.peers[room.control?.role ?? 'host']) stagePlayback(room, 'pause', undefined, undefined, room.pauseAt, 0)
    room.pauseAt = null
    changed = true
  }
  if (room.start?.expiresAt <= now) {
    clearStart(room, START_ERROR)
    changed = true
  }
  return changed
}

async function findRoom(db, id, now, knownRevision = -1) {
  const row = await db.prepare(`SELECT revision, CASE WHEN revision != ? OR update_at <= ? THEN state END AS state
    FROM rooms WHERE id = ? AND expires_at > ?`).bind(knownRevision, now, id, now).first()
  return row && { revision: row.revision, room: row.state === null ? null : JSON.parse(row.state) }
}

// A room can be opened in multiple Worker instances. Only commit against the revision we read.
async function updateRoom(db, id, transform, initial, reserveUpload = 0) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const current = attempt === 0 && initial ? initial : await findRoom(db, id, Date.now())
    const now = Date.now()
    if (!current || current.room.expiresAt <= now) return null
    const { room, revision } = current
    const expired = expireRoomState(room, now)
    const result = transform(room, now) ?? {}
    if (!result.changed && !expired) return { ...result, room, revision }
    if (room.start?.waiting.length === 0) finishStart(room, now)
    let statement
    let values
    if (result.remove) {
      statement = 'DELETE FROM rooms WHERE id = ? AND revision = ?'
      values = [id, revision]
    } else {
      statement = 'UPDATE rooms SET revision = revision + 1, update_at = ?, state = ? WHERE id = ? AND revision = ?'
      values = [nextRoomUpdate(room), JSON.stringify(room), id, revision]
      if (reserveUpload) {
        statement += ' AND ? + (SELECT COALESCE(SUM(COALESCE(json_extract(state, \'$.file.size\'), 0) '
          + "+ COALESCE((SELECT SUM(json_extract(value, '$.file.size')) FROM json_each(rooms.state, '$.videoQueue')), 0) "
          + '+ COALESCE(json_extract(state, \'$.upload.size\'), 0)), 0) FROM rooms WHERE id != ? AND expires_at > ?) <= ?'
        const queuedBytes = room.videoQueue.reduce((sum, item) => sum + (item.file?.size ?? 0), 0)
        values.push(reserveUpload + (room.file?.size ?? 0) + queuedBytes, id, now, ROOM_FILES_LIMIT)
      }
    }
    const write = await db.prepare(statement).bind(...values).run()
    if (write.meta.changes === 1) return { ...result, room, revision: revision + 1 }
    if (reserveUpload) {
      const row = await db.prepare('SELECT revision FROM rooms WHERE id = ?').bind(id).first()
      if (row?.revision === revision) return { full: true }
    }
  }
  throw new Error('Room state changed repeatedly during an update')
}

function refreshVideoTitles(db, context, id, sources) {
  const update = resolveVideoTitles(sources, lookupVideoTitle, (titles) =>
    updateRoom(db, id, (room) => applyVideoTitles(room, titles)))
  if (update) context.waitUntil(update)
}

export async function cleanupExpiredRooms(env, now = Date.now()) {
  const expired = await env.DB.prepare('DELETE FROM rooms WHERE expires_at <= ? RETURNING state').bind(now).all()
  await sweepExpiredFiles(env.BUCKET, now, expired.results.map(({ state }) => JSON.parse(state)))
}

async function createRoom(db, bucket, session, context, selection, videos) {
  const now = Date.now()
  const room = newRoom(token(12), session, now)
  room.videoQueue = videos
  if (selection) changeSource(room, selection, now)
  const [expired, write] = await db.batch([
    db.prepare('DELETE FROM rooms WHERE expires_at <= ? RETURNING state').bind(now),
    db.prepare(`INSERT INTO rooms (id, expires_at, update_at, state)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM rooms) < 100`)
      .bind(room.id, room.expiresAt, room.expiresAt, JSON.stringify(room)),
  ])
  if (bucket) context.waitUntil(sweepExpiredFiles(bucket, now, expired.results.map(({ state }) => JSON.parse(state))))
  if (write.meta.changes !== 1) return json(503, { error: 'Достигнут предел открытых комнат.' })
  refreshVideoTitles(db, context, room.id, [room.media, ...videos.map(({ media }) => media)])
  return json(201, { id: room.id, connectionId: room.creationId })
}

async function roomAction(request, env, id, operation, session, context) {
  const db = env.DB
  const current = await findRoom(db, id, Date.now())
  if (!current) return json(404, ROOM_ENDED)
  const role = roleOf(current.room, session)
  if (operation === 'join' && role) {
    const previous = request.headers.get('X-Nrave-Connection')
    if (previous && current.room.peers[role] && !activeConnection(current.room, role, previous)) return json(409, INACTIVE_TAB)
    return json(200, { role })
  }
  if (operation === 'join' && !allowRequest(session, 'join')) return json(429, REQUEST_LIMITED)
  if (!canEditVideo(current.room, role, operation) && operation !== 'join' && !(operation === 'suggestion' && role)) return json(403, HOST_ONLY)
  const active = (room) => activeConnection(room, role, request.headers.get('X-Nrave-Connection'))
  if (operation !== 'join' && !active(current.room)) return json(409, INACTIVE_TAB)
  const modify = (transform, initial) => updateRoom(db, id, (room, now) => {
    if (operation !== 'join' && !active(room)) return { response: json(409, INACTIVE_TAB) }
    if (operation !== 'join' && operation !== 'suggestion' && !canEditVideo(room, role, operation)) return { response: json(403, HOST_ONLY) }
    return transform(room, now)
  }, initial)

  const input = await readJson(request)
  if (operation === 'queue') {
    if (role !== 'host' && input?.action !== 'add') return json(403, HOST_ONLY)
    const command = await readVideoQueueAction(input, youtubeMetadataLookup(env.NRAVE_YOUTUBE_API_KEY), current.room)
    const result = await modify((room, now) => applyVideoQueueAction(room, command, now, leadTime(room)))
    if (result?.response) return result.response
    if (result) refreshVideoTitles(db, context, id, [result.sourceChanged ? result.room.media : command.item?.media])
    await discardRoomFiles(env.BUCKET, result?.files)
    return result ? json(200, { ok: true }) : json(404, ROOM_ENDED)
  }
  if (operation === 'source') {
    const ticket = await modify((room) => {
      room.sourceRequest += 1
      return { changed: true }
    }, current)
    if (!ticket) return json(404, ROOM_ENDED)
    if (ticket.response) return ticket.response
    const selection = await selectMedia(input, youtubeMetadataLookup(env.NRAVE_YOUTUBE_API_KEY))
    const result = await modify((room, now) => {
      if (room.sourceRequest !== ticket.room.sourceRequest) return { response: json(409, { error: 'Вы уже выбрали другую ссылку.' }) }
      const files = detachRoomFiles(room)
      changeSource(room, selection, now)
      if (typeof input?.url === 'string' && input.url.trim() === room.suggestion?.url) room.suggestion = null
      return { changed: true, files }
    })
    if (result?.changed && !result.response) refreshVideoTitles(db, context, id, [result.room.media])
    await discardRoomFiles(env.BUCKET, result?.files)
    return result ? result.response ?? json(200, { ok: true }) : json(404, ROOM_ENDED)
  }

  let inviteHash
  let newInvite
  let previousHash
  if (operation === 'join') {
    if (typeof input?.invite === 'string' && /^[A-Za-z0-9_-]{32}$/.test(input.invite)) inviteHash = await hash(input.invite)
  } else if (operation === 'invite') {
    newInvite = token(24)
    inviteHash = await hash(newInvite)
    if (typeof input?.previous === 'string') previousHash = await hash(input.previous)
  }

  const result = await modify((room, now) => {
    const currentRole = roleOf(room, session)
    if (operation === 'join') {
      const result = joinRoom(room, session, inviteHash, now)
      return { changed: result.joined, response: json(result.status ?? 200, result.body ?? { role: result.role }) }
    }
    if (operation === 'suggestion') {
      if (!currentRole) return { response: json(403, INVITE_REQUIRED) }
      if (currentRole !== 'host') {
        const { media } = parseMediaLink(input?.url)
        room.suggestion = { url: input.url.trim(), title: media.title }
      } else if (input?.url === room.suggestion?.url) {
        room.suggestion = null
      }
      return { changed: true }
    }
    if (operation === 'close') return {
      changed: true, remove: true, files: room,
      response: json(200, { ok: true, queue: saveableQueue(videoQueueSnapshot(room).items) }),
    }
    if (operation === 'video-access') {
      return setVideoAccess(room, input) ? { changed: true } : { response: json(409, { error: 'Не удалось изменить права участника.' }) }
    }
    if (operation === 'release') {
      return releaseSeat(room, input?.role) ? { changed: true } : { response: json(409, SEAT_UNAVAILABLE) }
    }
    const invite = manageInvite(room, now, input?.revoke === true, previousHash, inviteHash)
    if (!invite) return { response: json(409, ROOM_FULL) }
    return { changed: !invite.reused, response: json(200, invite.revoked ? invite
      : { ...invite, token: invite.reused ? input.previous : newInvite }) }
  }, current)
  if (result?.files) await discardRoomFiles(env.BUCKET, result.files)
  return result ? result.response ?? json(200, { ok: true }) : json(404, ROOM_ENDED)
}

async function openSocket(db, bucket, id, session, protocol) {
  const connectionId = token(12)
  const tabId = crypto.randomUUID()
  const connected = await updateRoom(db, id, (room, now) => {
    const role = roleOf(room, session)
    if (!role) return
    if (!canOpenSocket(room, role, protocol)) return { replaced: true }
    const expiresAt = now + PEER_LEASE
    room.peers[role] = { id: connectionId, tabId, ready: false, rtt: 0, expiresAt }
    if (role === (room.control?.role ?? 'host')) room.pauseAt = null
    if (role === 'host') delete room.creationId
    return { changed: true, role, expiresAt }
  })
  if (connected?.replaced) return json(409, INACTIVE_TAB)
  if (!connected?.role) return json(403, INVITE_REQUIRED)

  const { role } = connected
  const [client, socket] = Object.values(new WebSocketPair())
  let queue = Promise.resolve()
  let expiresAt = connected.expiresAt
  let revision = -1
  let sentChat = { epoch: -1, sequence: 0, reactionRevision: 0 }
  let lastTimeline = ''
  let lastPresence = ''
  let lastSuggestion = ''
  let lastQueueRevision = -1
  let lastProfileRevision = -1
  let lastPull = -Infinity
  let pullQueued = false
  let controlState

  function send(message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  function close(code, reason) {
    if (code === 4001) send({ type: 'replaced' })
    if (socket.readyState === WebSocket.OPEN) socket.close(code, reason)
  }

  function publish(room, resume, cursor) {
    const now = Date.now()
    const timeline = playbackSnapshot(room, now)
    const members = presence(room, now)
    const suggestion = { type: 'suggestion', suggestion: suggestionFor(room, role) }
    const videos = videoQueueSnapshot(room)
    const timelineText = JSON.stringify(timeline)
    const presenceText = JSON.stringify(members)
    const suggestionText = JSON.stringify(suggestion)
    if (resume) {
      send({ type: 'resumed', id: resume.id, connectionId, tabId, clientTime: resume.clientTime, serverTime: now,
        timeline, presence: members, suggestion: suggestion.suggestion, queue: videos, pollInterval: POLL_INTERVAL })
    } else {
      if (timelineText !== lastTimeline) send(timeline)
      if (presenceText !== lastPresence) send(members)
      if (suggestionText !== lastSuggestion) send(suggestion)
      if (videos.revision !== lastQueueRevision) send({ type: 'video-queue', queue: videos })
    }
    const profileRevision = room.profileRevision ?? 0
    if (resume || profileRevision !== lastProfileRevision) send(roomProfiles(room))
    lastProfileRevision = profileRevision
    for (const update of chatUpdatesSince(room, resume ? null : cursor)) send(update)
    sentChat = { epoch: room.chat.epoch, sequence: room.chat.sequence, reactionRevision: room.chat.reactionRevision ?? 0 }
    lastTimeline = timelineText
    lastPresence = presenceText
    lastSuggestion = suggestionText
    lastQueueRevision = videos.revision
  }

  async function handleMessage(message) {
    const now = Date.now()
    const resume = message.type === 'resume'
    const pull = message.type === 'pull' || message.type === 'chat-sync'
    const cursor = pull && Object.hasOwn(message, 'chat') ? message.chat : sentChat
    // A delivered WebSocket frame does not tell us whether the browser applied the message.
    const chatBehind = cursor?.epoch !== sentChat.epoch || cursor?.sequence !== sentChat.sequence
      || (cursor?.reactionRevision ?? sentChat.reactionRevision) !== sentChat.reactionRevision
    const touch = expiresAt - now <= PEER_LEASE - LEASE_REFRESH
    const current = await findRoom(db, id, now, pull && !touch && !chatBehind ? revision : -1)
    if (!current) return close(4004, 'room-closed')
    if (!current.room) return
    const result = await updateRoom(db, id, (room, time) => {
      if (roleOf(room, session) !== role) return { close: 4003 }
      const peer = room.peers[role]
      if (peer?.id !== connectionId) return { close: peer ? 4001 : 1012 }
      if (touch) {
        peer.expiresAt = time + PEER_LEASE
        if (Number.isFinite(message.rtt)) peer.rtt = Math.min(1500, Math.max(0, message.rtt))
      }
      if (resume || pull) return { changed: touch }
      if (message.type === 'visibility') {
        const change = updatePeerVisibility(room, role, message.hidden, time)
        return { changed: Boolean(change) || touch }
      }
      if (message.type === 'nickname') return { changed: updateNickname(room, role, message.nickname) || touch }
      if (message.type === 'profile') return { changed: updateRoomProfile(room, role, message) || touch }
      if (message.type === 'chat-typing') {
        const typingChanged = updateChatTyping(room, role, message, time)
        return { changed: touch || typingChanged }
      }
      if (message.type === 'chat-react') {
        const reactionChanged = updateChatReaction(room, role, message)
        return { changed: touch || Boolean(reactionChanged) }
      }
      if (message.type === 'chat-send') {
        const chat = addChatMessage(room, role, message, time)
        return { changed: touch || Boolean(chat?.update), response: chat?.response }
      }
      const validation = checkPlaybackMessage(room, role, message)
      if (validation === 'stale') return { changed: touch, response: playbackSnapshot(room, time) }
      if (validation !== 'accepted') return { changed: touch }

      if (message.type === 'transfer-control') {
        if (setPlaybackController(room, message.role, message.controlVersion, message.guestEpoch, time)) {
          room.pauseAt = null
          return { changed: true }
        }
        return { changed: touch, response: playbackSnapshot(room, time) }
      }
      if (message.type === 'ended') return advanceVideoQueue(room, message.observedRevision, time, message.position, role) ?? { changed: touch }
      if (message.type === 'ready') {
        const changed = updatePlayerReadiness(peer, message, time)
        if (changed && Number.isFinite(message.rtt)) peer.rtt = Math.min(1500, Math.max(0, message.rtt))
        const playbackChanged = observeRutubePlayback(room, role, message.playback, time)
        return { changed: touch || changed || playbackChanged }
      } else if (message.type === 'wait-for-peer') {
        return { changed: waitForPeer(room, role, time, leadTime(room)) || touch }
      } else if (message.type === 'skip-wait') {
        if (!skipWait(room, role, message)) return { changed: touch }
      } else if (message.type === 'prepared') {
        if (!removeFromStart(room, role)) return { changed: touch }
      } else if (message.type === 'duration') {
        room.media.duration = message.duration
      } else if (message.type === 'control') {
        const command = checkControlCommand(room, role, message, controlState, time)
        if (!command) return { changed: touch }
        if (command.limited) return { changed: touch, response: playbackSnapshot(room, time) }
        if (!command.allowed) return { changed: touch, control: command.state }
        const { action, position, observedRevision } = message
        if (command.prepare) prepareStart(room, position, observedRevision, time)
        else {
          clearStart(room)
          stagePlayback(room, action, position, observedRevision, time, leadTime(room))
        }
        return { changed: true, control: command.state }
      } else return { changed: touch }
      return { changed: true }
    }, current)
    if (!result) return close(4004, 'room-closed')
    if (result.close) return close(result.close, 'room-peer-changed')
    if (result.control) controlState = result.control
    expiresAt = result.room.peers[role].expiresAt
    if (resume || chatBehind || revision !== result.revision) publish(result.room, resume && message, cursor)
    revision = result.revision
    if (result.response) send(result.response)
    if (result.files) await discardRoomFiles(bucket, result.files)
  }

  socket.accept()
  socket.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string' || roomMessageTooLarge(data)) {
      close(1009, 'message-too-large')
      return
    }
    const message = parseRoomCommand(data)
    if (!message) return
    if (message.type === 'ping') {
      send({ type: 'pong', clientTime: message.clientTime, serverTime: Date.now() })
      return
    }
    const pull = message.type === 'pull' || message.type === 'chat-sync'
    if (pull) {
      const now = Date.now()
      if (pullQueued || now - lastPull < 190) return
      lastPull = now
      pullQueued = true
    }
    queue = queue.then(() => handleMessage(message)).catch(() => close(1011, 'room-unavailable')).finally(() => {
      if (pull) pullQueued = false
    })
  })
  socket.addEventListener('close', () => {
    // An expired lease also handles a dropped connection or a stopped Worker instance.
    const release = () => updateRoom(db, id, (room, now) => {
      if (room.peers[role]?.id !== connectionId) return
      disconnectPeer(room, role, now)
      return { changed: true }
    }).catch(() => {})
    queue = queue.then(release)
  })
  return new Response(null, { status: 101, webSocket: client, headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : {} })
}

export async function handleRoomRequest(request, env, url, context) {
  const route = url.pathname.match(ROOM_ROUTE)
  const fileRoute = url.pathname.match(ROOM_FILE_ROUTE)
  const upgrade = route?.[2] === 'socket'
  const origin = request.headers.get('Origin')
  const fileRead = fileRoute?.[4] && (request.method === 'GET' || request.method === 'HEAD')
  if (!fileRead && origin !== url.origin && origin !== env.NRAVE_ORIGIN) return json(403, { error: 'Запрос должен быть отправлен из NRAVE.' })
  if (!fileRoute && (upgrade ? request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' : request.method !== 'POST')) {
    return json(403, { error: 'Запрос должен быть отправлен из NRAVE.' })
  }

  const cookie = sessionCookie(request.headers.get('Cookie') ?? '')
  if (url.pathname === '/api/session') {
    const secure = origin?.startsWith('https:') ? '; Secure' : ''
    return json(200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=${cookie ?? token(32)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=172800${secure}` })
  }
  if (!cookie) {
    if (fileRead) return json(404, { error: 'Файл недоступен в этой комнате.' })
    return json(401, { error: 'Обновите страницу, чтобы открыть сессию.' })
  }
  const session = await hash(cookie)
  try {
    if (url.pathname === '/api/rooms') {
      if (!allowRequest(session, 'create')) return json(429, REQUEST_LIMITED)
      const input = await readJson(request, ROOM_CREATION_LIMIT)
      const lookupYoutube = youtubeMetadataLookup(env.NRAVE_YOUTUBE_API_KEY)
      const selection = await selectResumeMedia(input, lookupYoutube)
      const videos = await restoreVideoQueue(input?.queue, lookupYoutube)
      return await createRoom(env.DB, env.BUCKET, session, context, selection, videos)
    }
    if (fileRoute) {
      const id = fileRoute[1]
      const current = await findRoom(env.DB, id, Date.now())
      return await handleRoomFiles(request, fileRoute, {
        bucket: env.BUCKET, room: current?.room, session,
        apply: (transform, reserveUpload) => updateRoom(env.DB, id, transform, undefined, reserveUpload),
      })
    }
    if (!route) return json(404, { error: 'Этот адрес недоступен.' })
    if (upgrade) return await openSocket(env.DB, env.BUCKET, route[1], session, request.headers.get('Sec-WebSocket-Protocol'))
    return await roomAction(request, env, route[1], route[2], session, context)
  } catch (error) {
    if (error instanceof MediaError) return json(error.status, { error: error.message })
    console.error('NRAVE room request failed', error.message)
    return json(503, { error: 'Сервер комнаты временно недоступен. Попробуйте ещё раз.' })
  }
}
