import { createHash, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { saveableQueue } from '../shared/video-queue.js'
import { readJson, sendJson } from './http-json.js'
import { createLocalFileBucket } from './local-files.js'
import { MediaError, parseMediaLink, resolveVideoTitles, selectMedia, selectResumeMedia } from './media.js'
import { ROOM_MESSAGE_LIMIT, checkControlCommand, checkPlaybackMessage, parseRoomCommand } from './room-commands.js'
import { ROOM_FILE_ROUTE, createRoomFileHandler, detachRoomFiles, discardRoomFiles } from './room-files.js'
import { advanceVideoQueue, applyVideoQueueAction, applyVideoTitles, readVideoQueueAction, restoreVideoQueue, videoQueueSnapshot } from './video-queue.js'
import {
  CONTROLLER_GRACE, COOKIE_NAME, INVITE_LIFETIME, ROOM_CREATION_LIMIT, ROOM_ROUTE, START_ERROR,
  addChatMessage, changeSource, chatSnapshot, chatUpdatesSince, clearStart, emptyChat, newRoom,
  playbackSnapshot as snapshotAt, prepareStart, presence, roleOf, sessionCookie, setPlaybackController, stagePlayback, startWaitingFor,
  observeRutubePlayback, updateChatReaction, updateChatTyping, updateNickname, updatePlayerReadiness, waitForPeer,
} from './room-state.js'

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
  send(room.peers.host, message)
  send(room.peers.guest, message)
}

function playbackSnapshot(room, now = playbackTime()) {
  return snapshotAt(room, now)
}

function playbackLead(room) {
  const rtt = Math.max(room.peers.host?.rtt ?? 0, room.peers.guest?.rtt ?? 0)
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
  clearStart(room)
  schedulePlayback(room, 'play', start.position, revision)
}

function armStartTimeout(room, start) {
  start.timer = setTimeout(() => {
    if (room.start !== start) return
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

function suggestionMessage(room) {
  return { type: 'suggestion', suggestion: room.suggestion }
}

function publishQueueChange(room, result) {
  if (result.sourceChanged && room.start) armStartTimeout(room, room.start)
  if (result.sourceChanged || result.playbackChanged) broadcast(room, playbackSnapshot(room))
  if (result.sourceChanged) broadcast(room, presence(room))
  broadcast(room, { type: 'video-queue', queue: videoQueueSnapshot(room) })
  if (result.suggestionChanged) broadcast(room, suggestionMessage(room))
}

function issueInvite(room) {
  const token = randomBytes(24).toString('base64url')
  room.invite = { hash: digest(token), expiresAt: Date.now() + INVITE_LIFETIME }
  return token
}

export function createRoomService(isAllowedOrigin, lookupYoutube, lookupVideoTitle) {
  const rooms = new Map()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: ROOM_MESSAGE_LIMIT })
  const bucket = createLocalFileBucket()
  const { handle: handleRoomFiles, expireIdleUploads } = createRoomFileHandler({ idleTimeout: 5 * 60_000 })

  function closeRoom(room) {
    rooms.delete(room.id)
    clearTimeout(room.controllerGraceTimer)
    clearStart(room)
    for (const peer of Object.values(room.peers)) peer?.socket.close(4004, 'room-closed')
    return discardRoomFiles(bucket, detachRoomFiles(room))
  }

  function getRoom(id) {
    const room = rooms.get(id)
    if (!room || room.expiresAt > Date.now()) return room
    closeRoom(room)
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
      if (rooms.size >= 100) return sendJson(response, 503, { error: 'Достигнут предел открытых комнат.' })
      const id = randomBytes(12).toString('base64url')
      const now = playbackTime()
      const room = newRoom(id, session, now, Date.now())
      room.videoQueue = videos
      if (selection) changeSource(room, selection, now)
      rooms.set(id, room)
      refreshVideoTitles(room, [room.media, ...videos.map(({ media }) => media)])
      return sendJson(response, 201, { id })
    }

    const route = path.match(ROOM_ROUTE)
    if (!route) return sendJson(response, 404, { error: 'Этот адрес недоступен.' })
    const room = getRoom(route[1])
    if (!room) return sendJson(response, 404, { error: 'Комната закрыта или срок её жизни истёк.' })
    const operation = route[2]
    const role = roleOf(room, session)

    if (operation === 'join') {
      if (role) return sendJson(response, 200, { role })
      const { invite } = (await readJson(request)) ?? {}
      if (getRoom(room.id) !== room) {
        return sendJson(response, 404, { error: 'Комната закрыта или срок её жизни истёк.' })
      }
      if (typeof invite !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(invite) || digest(invite) !== room.invite?.hash) {
        return sendJson(response, 403, { error: 'Попросите ведущего прислать действующее приглашение.' })
      }
      if (room.guest === session) return sendJson(response, 200, { role: 'guest' })
      if (room.guest) return sendJson(response, 409, { error: 'Место гостя уже занято.' })
      if (room.invite.expiresAt <= Date.now()) {
        return sendJson(response, 410, { error: 'Ссылка устарела. Попросите ведущего создать новую.' })
      }
      room.guest = session
      broadcast(room, presence(room))
      return sendJson(response, 200, { role: 'guest' })
    }

    if (operation === 'suggestion' && role) {
      const input = await readJson(request)
      if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
      if (roleOf(room, session) !== role) return sendJson(response, 403, { error: 'Место гостя уже передано другому участнику.' })
      if (role === 'host' && input?.url === room.suggestion?.url) {
        room.suggestion = null
      } else if (role === 'guest') {
        try {
          const { media } = parseMediaLink(input?.url)
          room.suggestion = { url: input.url.trim(), title: media.title }
        } catch (error) {
          if (!(error instanceof MediaError)) throw error
          return sendJson(response, error.status, { error: error.message })
        }
      }
      broadcast(room, suggestionMessage(room))
      return sendJson(response, 200, { ok: true })
    }

    if (role !== 'host') return sendJson(response, 403, { error: 'Этим действием управляет ведущий.' })

    if (operation === 'queue') {
      let result
      try {
        const command = await readVideoQueueAction(await readJson(request), lookupYoutube, room)
        if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
        result = applyVideoQueueAction(room, command, playbackTime(), playbackLead(room))
        refreshVideoTitles(room, [result.sourceChanged ? room.media : command.item?.media])
      } catch (error) {
        if (!(error instanceof MediaError)) throw error
        return sendJson(response, error.status, { error: error.message })
      }
      publishQueueChange(room, result)
      await discardRoomFiles(bucket, result.files)
      return sendJson(response, 200, { ok: true, placement: result.placement })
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
      if (room.sourceRequest !== attempt) return sendJson(response, 409, { error: 'Вы уже выбрали другую ссылку.' })
      const files = detachRoomFiles(room)
      changeSource(room, selection, playbackTime())
      broadcast(room, playbackSnapshot(room))
      broadcast(room, presence(room))
      refreshVideoTitles(room, [room.media])
      if (typeof input?.url === 'string' && input.url.trim() === room.suggestion?.url) {
        room.suggestion = null
        broadcast(room, suggestionMessage(room))
      }
      await discardRoomFiles(bucket, files)
      return sendJson(response, 200, { ok: true })
    }

    if (operation === 'invite') {
      if (room.guest) return sendJson(response, 409, { error: 'Место гостя уже занято.' })
      return sendJson(response, 200, { token: issueInvite(room) })
    }
    if (operation === 'replace-guest') {
      const input = await readJson(request)
      if (getRoom(room.id) !== room) return sendJson(response, 404, { error: 'Комната закрыта.' })
      if (!room.guest || input?.epoch !== room.chat.epoch) {
        return sendJson(response, 409, { error: 'Место гостя уже обновилось. Используйте текущее приглашение.' })
      }
      const previous = room.peers.guest
      room.peers.guest = null
      room.guest = null
      if (room.nicknames) delete room.nicknames.guest
      room.suggestion = null
      room.chat = emptyChat(room.chat.epoch + 1)
      const returnedControl = setPlaybackController(room, 'host', room.control.version)
      const wasWaiting = Boolean(room.waitingFor)
      room.waitingFor = null
      const token = issueInvite(room)
      previous?.socket.close(4003, 'guest-removed')
      if (room.start) {
        startWaitingFor(room, 'guest', false)
        finishStart(room)
      }
      if (returnedControl || wasWaiting) broadcast(room, playbackSnapshot(room))
      broadcast(room, { type: 'chat-snapshot', chat: chatSnapshot(room) })
      broadcast(room, suggestionMessage(room))
      broadcast(room, presence(room))
      return sendJson(response, 200, { token })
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
      socket, ready: false, pongAt: performance.now(), pingAt: 0, rtt: 0,
    }
    let controlState
    const previous = room.peers[role]
    room.peers[role] = peer
    startWaitingFor(room, role, true)
    previous?.socket.close(4001, 'replaced')
    if (role === room.control.role) clearTimeout(room.controllerGraceTimer)

    socket.on('error', () => socket.terminate())
    socket.on('pong', (data) => {
      peer.pongAt = performance.now()
      if (data.toString() === String(peer.pingAt)) peer.rtt = peer.pongAt - peer.pingAt
    })
    socket.on('close', () => {
      if (room.peers[role] !== peer) return
      room.peers[role] = null
      if (rooms.get(room.id) !== room) return
      broadcast(room, presence(room))
      const controls = role === room.control.role
      let timelineChanged = Boolean(room.waitingFor)
      room.waitingFor = null
      if (room.start) {
        if (controls) {
          clearStart(room)
          timelineChanged = true
        } else {
          startWaitingFor(room, role, false)
          finishStart(room)
        }
      }
      if (timelineChanged) broadcast(room, playbackSnapshot(room))
      if (controls) {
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
          type: 'resumed', id: message.id, clientTime: message.clientTime, serverTime: now,
          timeline: playbackSnapshot(room, now), presence: presence(room), suggestion: room.suggestion, queue: videoQueueSnapshot(room),
        })
        send(peer, { type: 'chat-snapshot', chat: chatSnapshot(room) })
      } else if (message.type === 'chat-sync') {
        for (const update of chatUpdatesSince(room, message.chat)) send(peer, update)
      } else if (message.type === 'nickname') {
        if (updateNickname(room, role, message.nickname)) broadcast(room, presence(room))
      } else if (message.type === 'chat-typing') {
        if (updateChatTyping(room, role, message, Date.now())) broadcast(room, presence(room))
      } else if (message.type === 'chat-react') {
        const update = updateChatReaction(room, role, message)
        if (update) broadcast(room, update)
      } else if (message.type === 'chat-send') {
        const result = addChatMessage(room, role, message, Date.now())
        if (result?.response) send(peer, result.response)
        if (result?.update) broadcast(room, result.update)
        if (result?.typingChanged) broadcast(room, presence(room))
      } else {
        const validation = checkPlaybackMessage(room, role, message)
        if (validation === 'stale') return send(peer, playbackSnapshot(room))
        if (validation !== 'accepted') return

        if (message.type === 'transfer-control') {
          if (setPlaybackController(room, message.role, message.controlVersion, message.guestEpoch)) {
            clearTimeout(room.controllerGraceTimer)
            broadcast(room, playbackSnapshot(room))
          } else send(peer, playbackSnapshot(room))
        } else if (message.type === 'ended') {
          const result = advanceVideoQueue(room, message.observedRevision, playbackTime(), message.position)
          if (result) {
            publishQueueChange(room, result)
            if (result.sourceChanged) refreshVideoTitles(room, [room.media])
            void discardRoomFiles(bucket, result.files)
          }
        } else if (message.type === 'prepared') {
          startWaitingFor(room, role, false)
          finishStart(room)
        } else if (message.type === 'ready') {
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
    void expireIdleUploads(bucket, rooms.values())
  }, 10_000).unref()

  async function close() {
    clearInterval(heartbeat)
    const releases = [...rooms.values()].map(closeRoom)
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    await Promise.all(releases)
    await expireIdleUploads(bucket, rooms.values())
    await bucket.close()
  }

  return { handleApi, upgrade, close }
}
