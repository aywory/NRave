const WINDOW = 60_000
const MAX_SESSIONS = 4096
export const REQUEST_LIMITED = { error: 'Слишком много попыток. Подождите минуту и повторите.' }

// Per process (or Worker isolate). Reconnecting existing members do not consume guest attempts.
export function createRoomLimiter() {
  const clients = new Map()
  return (session, action, now = Date.now()) => {
    for (const [key, client] of clients) {
      if (client.until > now) break
      clients.delete(key)
    }
    let client = clients.get(session)
    if (!client) {
      if (clients.size >= MAX_SESSIONS) clients.delete(clients.keys().next().value)
      client = { until: now + WINDOW, create: 0, join: 0, image: 0 }
      clients.set(session, client)
    }
    return ++client[action] <= (action === 'create' ? 12 : 60)
  }
}
