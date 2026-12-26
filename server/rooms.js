import { createHash, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { saveableQueue } from '../shared/video-queue.js'
import { readJson, sendJson } from './http-json.js'
import { createRoomLimiter, REQUEST_LIMITED } from './room-limits.js'
import { CHAT_MEDIA_ROUTE, createChatMedia } from './chat-media.js'
import { createLocalFileBucket } from './local-files.js'
import { MediaError, parseMediaLink, resolveVideoTitles, selectMedia, selectResumeMedia } from './media.js'
import { ROOM_MESSAGE_LIMIT, checkControlCommand, checkPlaybackMessage, parseRoomCommand } from './room-commands.js'
import { ROOM_FILE_ROUTE, createRoomFileHandler, discardRoomFiles } from './room-files.js'
import { advanceVideoQueue, applyVideoQueueAction, applyVideoTitles, readVideoQueueAction, restoreVideoQueue, videoQueueSnapshot } from './video-queue.js'
import {
  CONTROLLER_GRACE, COOKIE_NAME, INACTIVE_TAB, ROOM_CREATION_LIMIT, ROOM_FULL, ROOM_ROUTE, SEAT_UNAVAILABLE, START_ERROR,
  activeConnection, canEditVideo, setVideoAccess, canOpenSocket, detachRoomFiles, disconnectPlaybackPeer, manageInvite, releaseSeat, skipWait, suggestionFor,
  addChatMessage, changeSource, chatSnapshot, chatUpdatesSince, clearStart, joinRoom, newRoom,
  playbackSnapshot as snapshotAt, prepareStart, presence, removeFromStart, roleOf, roomProfiles, sessionCookie, setPlaybackController, stagePlayback,
  observeRutubePlayback, updateChatReaction, updateChatTyping, updateNickname, updatePeerVisibility, updatePlayerReadiness, updateRoomProfile, waitForPeer,
} from './room-state.js'

const ROOM_LIMIT = 100

function playbackTime() {
  return performance.timeOrigin + performance.now()
}

function digest(value) {
  return createHash('sha256').update(value).digest('base64url')
}

function send(peer, message) {
  if (peer?.socket.readyState === WebSocket.OPEN) {
    peer.socket.send(JSON.stringify(message))
  }
}

function broadcast(room, message) {
  for (const peer of Object.values(room.peers)) send(peer, message)
}

function playbackSnapshot(room, now = playbackTime()) {
  return snapshotAt(room, now)
}

function playbackLead(room) {
  const rtt = Math.max(0, ...Object.values(room.peers).map((peer) => peer?.rtt ?? 0))
  return Math.min(750, Math.max(190, Math.ceil(rtt) + 90))
}

function schedulePlayback(room, action, requestedPosition, observedRevision) {
  const now = playbackTime()
  stagePlayback(room, action, requestedPosition, observedRevision, now, playbackLead(room))
  broadcast(room, playbackSnapshot(room, now))
}

function finishStart(room) {
  const start = room.start
  if (!start || start.waiting.length > 0) return
  playbackSnapshot(room)
  const revision = (room.pending.at(-1) ?? room.active).revision
  room.measure?.('prepared', playbackTime() - start.requestedAt)
  clearStart(room)
  schedulePlayback(room, 'play', start.position, revision)
}

function armStartTimeout(room, start) {
  start.timer = setTimeout(() => {
    if (room.start !== start) return
    room.measure?.('timeout')
    clearStart(room, START_ERROR)
    broadcast(room, playbackSnapshot(room))
  }, Math.max(0, start.expiresAt - playbackTime())).unref()
}

function startTogether(room, position, observedRevision) {
  const now = playbackTime()
  const start = prepareStart(room, position, observedRevision, now)
  if (!start) return
  armStartTimeout(room, start)
  broadcast(room, playbackSnapshot(room, now))
}

function publishSuggestion(room) {
  send(room.peers.host, { type: 'suggestion', suggestion: room.suggestion })
}

function publishQueueChange(room, result) {
  if (result.sourceChanged && room.start) {
    if (room.start.waiting.length) armStartTimeout(room, room.start)
    else finishStart(room)
  }
  if (result.sourceChanged || result.playbackChanged) broadcast(room, playbackSnapshot(room))
  if (result.sourceChanged) broadcast(room, presence(room))
  broadcast(room, { type: 'video-queue', queue: videoQueueSnapshot(room) })
  if (result.suggestionChanged) publishSuggestion(room)
}

export function createRoomService(isAllowedOrigin, lookupYoutube, lookupVideoTitle, storage, reportMetrics) {
  const rooms = storage?.rooms ?? new Map()
  // Revisions are comparable only within a run. A recovered snapshot can predate the last broadcast.
  const serverRun = crypto.randomUUID()
  const allowRequest = createRoomLimiter()
  let measurements = {}
  let capacityRejections = 0
  function measureRoom(room) {
    if (!reportMetrics) return
    room.measure = (event, delay = 0) => {
      const key = room.media.provider
      const stats = measurements[key] ??= { prepared: 0, waitMs: 0, timeout: 0, skipped: 0, reconnect: 0, error: 0 }
      stats[event]++
      stats.waitMs += Math.round(delay)
    }
  }
  for (const room of rooms.values()) measureRoom(room)
  const metricsTimer = reportMetrics && setInterval(() => {
    let active = 0
    for (const room of rooms.values()) {
      if (Object.values(room.peers).some((peer) => peer?.socket.readyState === WebSocket.OPEN)) active++
    }
    reportMetrics({ ...measurements, rooms: { active, empty: rooms.size - active, limit: ROOM_LIMIT, rejected: capacityRejections } })
    measurements = {}
    capacityRejections = 0
  }, 60_000).unref()
  let closing = false
  const reportStorageError = (error) => console.error('NRAVE room storage failed', error.code ?? error.name)
  const checkpoint = storage && setInterval(() => storage.flush().catch(reportStorageError), 5000).unref()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: ROOM_MESSAGE_LIMIT })
  const bucket = createLocalFileBucket(undefined, storage)
  const { handle: handleRoomFiles, expireIdleUploads } = createRoomFileHandler({
    idleTimeout: 5 * 60_000, onQueueChange: publishQueueChange,
  })

  const chatMedia = createChatMedia(bucket, getRoom, reportStorageError)

  function closeRoom(room) {
    rooms.delete(room.id)
    clearTimeout(room.controllerGraceTimer)
    clearStart(room)
    for (const peer of Object.values(room.peers)) peer?.socket.close(4004, 'room-closed')
    return Promise.all([chatMedia.cleanup(room), storage?.remove(room.id), discardRoomFiles(bucket, room)])
  }

  function getRoom(id) {
    const room = rooms.get(id)
    if (!room || room.expiresAt > Date.now()) return room
    closeRoom(room).catch(reportStorageError)
  }

  function refreshVideoTitles(room, sources) {
    void resolveVideoTitles(sources, lookupVideoTitle, (titles) => {
      if (getRoom(room.id) !== room) return
      const { playbackChanged, queueTitleChanged } = applyVideoTitles(room, titles)
      if (playbackChanged) broadcast(room, playbackSnapshot(room))
      if (queueTitleChanged) broadcast(room, { type: 'video-queue', queue: videoQueueSnapshot(room) })
    })
  }

  async function handleApi(request, response, path) {
    const origin = request.headers.origin
    const imageRoute = path.match(CHAT_MEDIA_ROUTE)
    if (imageRoute) {
      const cookie = sessionCookie(request.headers.cookie)
      const session = cookie && digest(cookie)
      if (!['GET', 'HEAD'].includes(request.method) && !isAllowedOrigin(origin)) {
        return sendJson(response, 403, { error: 'Запрос должен быть отправлен из NRAVE.' })
      }
      if (session && request.method === 'POST' && !allowRequest(session, 'image')) return sendJson(response, 429, REQUEST_LIMITED)
      return chatMedia.handle(request, response, imageRoute, session)
    }
    const fileRoute = path.match(ROOM_FILE_ROUTE)
    if (fileRoute) {
      const read = fileRoute[4] && (request.method === 'GET' || request.method === 'HEAD')
      if (!read && !isAllowedOrigin(origin)) return sendJson(response, 403, { error: 'Запрос должен быть отправлен из NRAVE.' })
      const cookie = sessionCookie(request.headers.cookie)
      const id = fileRoute[1]
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Readable.toWeb(request)
      const controller = new AbortController()
      response.once('close', () => { if (!response.writableEnded) controller.abort() })
      const incoming = new Request('http://nrave.local' + path, {
        method: request.method, headers: request.headers, body, duplex: 'half', signal: controller.signal,
      })
      const result = await handleRoomFiles(incoming, fileRoute, {
        bucket, room: getRoom(id), session: cookie && digest(cookie),
        createUpload: bucket.createMultipartUpload,
        apply: (transform) => {
          const room = getRoom(id)
          if (!room) return null
          const result = transform(room, playbackTime()) ?? {}
          if (result.queueChange) publishQueueChange(room, result.queueChange)
          if (result.sourceChanged) {
            broadcast(room, playbackSnapshot(room))
            broadcast(room, presence(room))
          }
          return result
        },
      })
      response.writeHead(result.status, Object.fromEntries(result.headers))
      if (!result.body || request.method === 'HEAD') response.end()
      else await pipeline(Readable.fromWeb(result.body), response).catch((error) => {
        if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
      })
      return
    }

    if (request.method !== 'POST' || !isAllowedOrigin(origin)) {
      return sendJson(response, 403, { error: 'Запрос должен быть отправлен из NRAVE.' })
    }

    const cookie = sessionCookie(request.headers.cookie)
    if (path === '/api/session') {
      const value = cookie ?? randomBytes(32).toString('base64url')
      const secure = origin.startsWith('https:') ? '; Secure' : ''
      response.setHeader('Set-Cookie', `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=172800${secure}`)
      return sendJson(response, 200, { ok: true })
    }

    if (!cookie) return sendJson(response, 401, { error: 'Обновите страницу, чтобы открыть сессию.' })
    const session = digest(cookie)

    if (path === '/api/rooms') {
      if (!allowRequest(session, 'create')) return sendJson(response, 429, REQUEST_LIMITED)
      let selection
      let videos
      try {
        const input = await readJson(request, ROOM_CREATION_LIMIT)
        selection = await selectResumeMedia(input, lookupYoutube)
        videos = await restoreVideoQueue(input?.queue, lookupYoutube)
      } catch (error) {
        if (!(error instanceof MediaError)) throw error
        return sendJson(response, error.status, { error: error.message })
      }
      if (rooms.size >= ROOM_LIMIT) {
        // Expired rooms can still be waiting for the next heartbeat.
        for (const id of rooms.keys()) getRoom(id)
        if (rooms.size >= ROOM_LIMIT) {
          capacityRejections++
          return sendJson(response, 503, { error: 'Достигнут предел открытых комнат.' })
        }
      }
      const id = randomBytes(12).toString('base64url')
      const now = playbackTime()
      const room = newRoom(id, session, now, Date.now())
      measureRoom(room)
      room.videoQueue = videos
      if (selection) changeSource(room, selection, now)
      rooms.set(id, room)
      await storage?.save(room)
      refreshVideoTitles(room, [room.media, ...videos.map(({ media }) => media)])
      return sendJson(response, 201, { id, connectionId: room.creationId })
    }

    const route = path.match(ROOM_ROUTE)
    if (!route) return sendJson(response, 404, { error: 'Этот адрес недоступен.' })
    const room = getRoom(route[1])
    if (!room) return sendJson(response, 404, { error: 'Комната закрыта или срок её жизни истёк.' })
    const operation = route[2]
    const role = roleOf(room, session)

    if (operation === 'join') {
      if (role) {
        const previous = request.headers['x-nrave-connection']
        if (previous && room.peers[role] && !activeConnection(room, role, previous)) return sendJson(response, 409, INACTIVE_TAB)
        return sendJson(response, 200, { role })
      }
      if (!allowRequest(session, 'join')) return sendJson(response, 429, REQUEST_LIMITED)
      const { invite } = (await readJson(request)) ?? {}
      if (getRoom(room.id) !== room) {
        return sendJson(response, 404, { error: 'Комната закрыта или срок её жизни истёк.' })
      }
      const inviteHash = typeof invite === 'string' && /^[A-Za-z0-9_-]{32}$/.test(invite) ? digest(invite) : null
      const result = joinRoom(room, session, inviteHash, Date.now())
      if (result.joined) {
        broadcast(room, presence(room))
        await storage?.save(room)
      }
      return sendJson(response, result.status ?? 200, result.body ?? { role: result.role })
    }

    const active = () => activeConnection(room, role, request.headers['x-nrave-connection'])
    if (!role || (operation !== 'suggestion' && !canEditVideo(room, role, operation))) {
      return sendJson(response, 403, { error: 'Этим действием управляет ведущий.' })
    }
    if (!active()) return sendJson(response, 409, INACTIVE_TAB)
    if (operation === 'suggestion') {
      const input = await readJson(request)
      if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
      if (!active()) return sendJson(response, 409, INACTIVE_TAB)
      if (role === 'host' && input?.url === room.suggestion?.url) {
        room.suggestion = null
      } else if (role !== 'host') {
        try {
          const { media } = parseMediaLink(input?.url)
          room.suggestion = { url: input.url.trim(), title: media.title }
        } catch (error) {
          if (!(error instanceof MediaError)) throw error
          return sendJson(response, error.status, { error: error.message })
        }
      }
      publishSuggestion(room)
      return sendJson(response, 200, { ok: true })
    }

    if (operation === 'queue') {
      let result
      try {
        const input = await readJson(request)
        if (role !== 'host' && input?.action !== 'add') return sendJson(response, 403, { error: 'Только ведущий управляет очередью.' })
        const command = await readVideoQueueAction(input, lookupYoutube, room)
        if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
        if (!active()) return sendJson(response, 409, INACTIVE_TAB)
        if (!canEditVideo(room, role, operation)) return sendJson(response, 403, { error: 'Доступ отозван.' })
        result = applyVideoQueueAction(room, command, playbackTime(), playbackLead(room))
        refreshVideoTitles(room, [result.sourceChanged ? room.media : command.item?.media])
      } catch (error) {
        if (!(error instanceof MediaError)) throw error
        return sendJson(response, error.status, { error: error.message })
      }
      publishQueueChange(room, result)
      await discardRoomFiles(bucket, result.files)
      return sendJson(response, 200, { ok: true })
    }

    if (operation === 'source') {
      const attempt = ++room.sourceRequest
      const input = await readJson(request)
      let selection
      try {
        selection = await selectMedia(input, lookupYoutube)
      } catch (error) {
        if (!(error instanceof MediaError)) throw error
        return sendJson(response, error.status, { error: error.message })
      }
      if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
      if (!active()) return sendJson(response, 409, INACTIVE_TAB)
      if (!canEditVideo(room, role, operation)) return sendJson(response, 403, { error: 'Доступ отозван.' })
      if (room.sourceRequest !== attempt) return sendJson(response, 409, { error: 'Вы уже выбрали другую ссылку.' })
      const files = detachRoomFiles(room)
      changeSource(room, selection, playbackTime())
      broadcast(room, playbackSnapshot(room))
      broadcast(room, presence(room))
      refreshVideoTitles(room, [room.media])
      if (typeof input?.url === 'string' && input.url.trim() === room.suggestion?.url) {
        room.suggestion = null
        publishSuggestion(room)
      }
      await discardRoomFiles(bucket, files)
      return sendJson(response, 200, { ok: true })
    }

    if (operation === 'invite' || operation === 'release' || operation === 'video-access') {
      const input = await readJson(request)
      if (getRoom(room.id) !== room || !active()) return sendJson(response, 409, INACTIVE_TAB)
      if (operation === 'video-access') {
        if (!setVideoAccess(room, input)) return sendJson(response, 409, { error: 'Не удалось изменить права участника.' })
        broadcast(room, presence(room))
        await storage?.save(room)
        return sendJson(response, 200, { ok: true })
      }
      if (operation === 'release') {
        if (!releaseSeat(room, input?.role)) return sendJson(response, 409, SEAT_UNAVAILABLE)
        if (room.control.role === 'host' && room.peers.host) clearTimeout(room.controllerGraceTimer)
        broadcast(room, presence(room))
        broadcast(room, roomProfiles(room))
        broadcast(room, playbackSnapshot(room))
        await storage?.save(room)
        return sendJson(response, 200, { ok: true })
      }
      const token = randomBytes(24).toString('base64url')
      const previous = typeof input?.previous === 'string' ? digest(input.previous) : null
      const result = manageInvite(room, Date.now(), input?.revoke === true, previous, digest(token))
      if (!result) return sendJson(response, 409, ROOM_FULL)
      if (!result.reused) {
        broadcast(room, presence(room))
        await storage?.save(room)
      }
      return sendJson(response, 200, result.revoked ? result : { ...result, token: result.reused ? input.previous : token })
    }
    if (operation === 'close') {
      const queue = saveableQueue(videoQueueSnapshot(room).items)
      await closeRoom(room)
      return sendJson(response, 200, { ok: true, queue })
    }
    return sendJson(response, 404, { error: 'Этот адрес недоступен.' })
  }

  function ping(peer) {
    peer.pingAt = performance.now()
    peer.socket.ping(String(peer.pingAt))
  }

  function connect(socket, room, role) {
    const peer = {
      socket, id: randomBytes(18).toString('base64url'), tabId: crypto.randomUUID(),
      ready: false, pongAt: performance.now(), pingAt: 0, rtt: 0,
    }
    let controlState
    const previous = room.peers[role]
    if (room.connectedRoles?.has(role)) room.measure?.('reconnect')
    if (room.measure) (room.connectedRoles ??= new Set()).add(role)
    room.peers[role] = peer
    if (role === 'host') delete room.creationId
    // Some proxies drop the custom WebSocket close code.
    send(previous, { type: 'replaced' })
    previous?.socket.close(4001, 'replaced')
    if (role === room.control.role) clearTimeout(room.controllerGraceTimer)

    socket.on('error', () => socket.terminate())
    socket.on('pong', (data) => {
      peer.pongAt = performance.now()
      if (data.toString() === String(peer.pingAt)) peer.rtt = peer.pongAt - peer.pingAt
    })
    socket.on('close', () => {
      if (closing || room.peers[role] !== peer) return
      if (rooms.get(room.id) !== room) return
      const { pause, timelineChanged } = disconnectPlaybackPeer(room, role)
      broadcast(room, presence(room))
      if (room.start?.waiting.length === 0) finishStart(room)
      else if (timelineChanged) broadcast(room, playbackSnapshot(room))
      if (pause) {
        room.controllerGraceTimer = setTimeout(() => {
          if (room.peers[room.control.role] || !getRoom(room.id)) return
          playbackSnapshot(room)
          if ((room.pending.at(-1) ?? room.active).playing) schedulePlayback(room, 'pause')
        }, CONTROLLER_GRACE).unref()
      }
    })
    socket.on('message', (data, binary) => {
      if (binary || room.peers[role] !== peer || !getRoom(room.id)) return
      const message = parseRoomCommand(data.toString())
      if (!message) return

      if (message.type === 'ping') {
        send(peer, { type: 'pong', clientTime: message.clientTime, serverTime: playbackTime() })
      } else if (message.type === 'resume') {
        const now = playbackTime()
        send(peer, {
          type: 'resumed', id: message.id, connectionId: peer.id, tabId: peer.tabId, serverRun, clientTime: message.clientTime, serverTime: now,
          timeline: playbackSnapshot(room, now), presence: presence(room), suggestion: suggestionFor(room, role), queue: videoQueueSnapshot(room),
        })
        send(peer, roomProfiles(room))
        send(peer, { type: 'chat-snapshot', chat: chatSnapshot(room) })
      } else if (message.type === 'visibility') {
        const change = updatePeerVisibility(room, role, message.hidden, playbackTime())
        if (change) {
          broadcast(room, presence(room))
          if (room.start?.waiting.length === 0) finishStart(room)
          else if (change.timelineChanged) broadcast(room, playbackSnapshot(room))
        }
      } else if (message.type === 'chat-sync') {
        for (const update of chatUpdatesSince(room, message.chat)) send(peer, update)
      } else if (message.type === 'nickname') {
        if (updateNickname(room, role, message.nickname)) broadcast(room, presence(room))
      } else if (message.type === 'profile') {
        const revision = room.profileRevision
        if (updateRoomProfile(room, role, message)) {
          broadcast(room, presence(room))
          if (room.profileRevision !== revision) broadcast(room, roomProfiles(room))
        }
      } else if (message.type === 'chat-typing') {
        if (updateChatTyping(room, role, message, Date.now())) broadcast(room, presence(room))
      } else if (message.type === 'chat-react') {
        const update = updateChatReaction(room, role, message)
        if (update) broadcast(room, update)
      } else if (message.type === 'chat-send') {
        const result = addChatMessage(room, role, message, Date.now(), chatMedia.resolve)
        chatMedia.commit(room, result)
        if (result?.response) send(peer, result.response)
        if (result?.update) broadcast(room, result.update)
        if (result?.typingChanged) broadcast(room, presence(room))
      } else {
        const validation = checkPlaybackMessage(room, role, message)
        if (validation === 'stale') return send(peer, playbackSnapshot(room))
        if (validation !== 'accepted') return

        if (message.type === 'transfer-control') {
          if (setPlaybackController(room, message.role, message.controlVersion, message.guestEpoch, playbackTime())) {
            clearTimeout(room.controllerGraceTimer)
            broadcast(room, playbackSnapshot(room))
          } else send(peer, playbackSnapshot(room))
        } else if (message.type === 'ended') {
          const result = advanceVideoQueue(room, message.observedRevision, playbackTime(), message.position, role)
          if (result && !result.deferred) {
            publishQueueChange(room, result)
            if (result.sourceChanged) refreshVideoTitles(room, [room.media])
            void discardRoomFiles(bucket, result.files)
          }
        } else if (message.type === 'skip-wait') {
          if (!skipWait(room, role, message)) return
          room.measure?.('skipped')
          if (room.start) finishStart(room)
          else broadcast(room, playbackSnapshot(room))
        } else if (message.type === 'prepared') {
          if (!removeFromStart(room, role)) return
          finishStart(room)
          if (room.start) broadcast(room, playbackSnapshot(room))
        } else if (message.type === 'ready') {
          if (!message.ready && message.issue === 'error' && peer.issue !== 'error') room.measure?.('error')
          if (updatePlayerReadiness(peer, message, Date.now())) broadcast(room, presence(room))
          const active = room.active
          observeRutubePlayback(room, role, message.playback, playbackTime())
          if (room.active !== active) broadcast(room, playbackSnapshot(room))
        } else if (message.type === 'wait-for-peer') {
          if (waitForPeer(room, role, playbackTime(), playbackLead(room), Date.now())) broadcast(room, playbackSnapshot(room))
        } else if (message.type === 'duration') {
          room.media = { ...room.media, duration: message.duration }
          broadcast(room, playbackSnapshot(room))
        } else if (message.type === 'control') {
          const command = checkControlCommand(room, role, message, controlState, Date.now())
          if (!command) return
          if (command.limited) return send(peer, playbackSnapshot(room))
          controlState = command.state
          if (!command.allowed) return
          const { action, position, observedRevision } = message
          if (command.prepare) startTogether(room, position, observedRevision)
          else {
            clearStart(room)
            schedulePlayback(room, action, position, observedRevision)
          }
        }
      }
    })

    broadcast(room, presence(room))
    ping(peer)
  }

  function upgrade(request, socket, head) {
    const route = request.url?.match(ROOM_ROUTE)
    const room = route?.[2] === 'socket' && getRoom(route[1])
    const cookie = sessionCookie(request.headers.cookie)
    const role = room && cookie && roleOf(room, digest(cookie))
    if (!role || !isAllowedOrigin(request.headers.origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    if (!canOpenSocket(room, role, request.headers['sec-websocket-protocol'])) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => connect(webSocket, room, role))
  }

  const heartbeat = setInterval(() => {
    const now = performance.now()
    for (const room of rooms.values()) {
      if (!getRoom(room.id)) continue
      for (const peer of Object.values(room.peers)) {
        if (peer?.socket.readyState !== WebSocket.OPEN) continue
        if (now - peer.pongAt > 25_000) peer.socket.terminate()
        else ping(peer)
      }
    }
    void chatMedia.cleanup().catch(reportStorageError)
    void expireIdleUploads(bucket, rooms.values())
  }, 10_000).unref()

  async function close() {
    closing = true
    clearInterval(heartbeat)
    clearInterval(checkpoint)
    clearInterval(metricsTimer)
    const releases = []
    for (const room of rooms.values()) {
      if (!storage) releases.push(closeRoom(room))
      else {
        clearTimeout(room.controllerGraceTimer)
        clearStart(room)
        releases.push(storage.save(room))
      }
    }
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    await Promise.all(releases)
    await expireIdleUploads(bucket, rooms.values())
    await chatMedia.cleanup(null, Infinity)
    await bucket.close()
  }

  return { handleApi, upgrade, close }
}
