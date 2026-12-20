const connections = new WeakMap()

export function watchConnection(page, diagnostic) {
  if (connections.has(page)) return
  connections.set(page, '')
  page.on('websocket', (socket) => {
    if (!socket.url().endsWith('/socket')) return
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString())
      if (message.type === 'resumed') connections.set(page, message.connectionId)
      if (message.type === 'timeline') diagnostic?.(message)
    })
    if (diagnostic) socket.on('framesent', ({ payload }) => diagnostic(JSON.parse(payload.toString())))
  })
}

export function roomHeaders(page, origin) {
  return { Origin: origin, 'X-Nrave-Connection': connections.get(page) ?? '' }
}
