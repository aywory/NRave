export const roomPagePath = /^\/r\/([A-Za-z0-9_-]{16})\/?$/

const hostedRoomOrigins = new Set([
  'https://nrave.onrender.com',
  'https://nrave.epic-mouse-9960.chatgpt.site',
])

export function parseRoomLink(value: string) {
  let url: URL
  try { url = new URL(value.trim(), location.origin) } catch { return null }
  if (url.origin !== location.origin && !hostedRoomOrigins.has(url.origin)) return null
  return roomPagePath.test(url.pathname) && !url.username && !url.password ? url : null
}
