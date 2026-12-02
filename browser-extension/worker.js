import { parseMediaLink } from './shared/media-links.js'
import { VIDEO_PLATFORMS, VIDEO_PICKER_LIFETIME } from './shared/video-platforms.js'

const storage = chrome.storage.session
const processing = new Set()
const selectionKey = (tab) => `video-selection:${tab}`

function isRoom(sender) {
  if (!sender.url || !sender.documentId || sender.tab?.id === undefined || sender.frameId !== 0) return false
  const page = new URL(sender.url)
  const local = page.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(page.hostname)
  return (local || page.origin === 'https://nrave.onrender.com') && /^\/r\/[\w-]{16}\/?$/.test(page.pathname)
}

async function openPlatform(message, sender) {
  const tab = await chrome.tabs.create({ windowId: sender.tab.windowId, url: 'about:blank', active: false })
  const key = selectionKey(tab.id)
  try {
    await storage.set({ [key]: {
      roomTab: sender.tab.id, document: sender.documentId, id: message.id, provider: message.provider,
      expires: Date.now() + VIDEO_PICKER_LIFETIME,
    } })
    await chrome.tabs.update(tab.id, { url: VIDEO_PLATFORMS[message.provider].home, active: true })
    return true
  } catch {
    await Promise.allSettled([storage.remove(key), chrome.tabs.remove(tab.id)])
    return false
  }
}

function sendToRoom(selection, type, data = {}) {
  return chrome.tabs.sendMessage(selection.roomTab, { type, id: selection.id, ...data }, { documentId: selection.document })
}

async function selectFromTab(tabId, url) {
  const key = selectionKey(tabId)
  const selection = (await storage.get(key))[key]
  if (!selection || processing.has(tabId)) return
  if (Date.now() >= selection.expires) {
    await storage.remove(key)
    return
  }
  try {
    if (parseMediaLink(url).media.provider !== selection.provider) return
  } catch { return }

  processing.add(tabId)
  try {
    await storage.remove(key)
    const result = await sendToRoom(selection, 'selected', { url })
    if (!result?.received) return
    const room = await chrome.tabs.update(selection.roomTab, { active: true })
    await chrome.windows.update(room.windowId, { focused: true })
    if (result.added && (await chrome.tabs.get(tabId)).url === url) await chrome.tabs.remove(tabId)
  } finally {
    processing.delete(tabId)
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'open' || !isRoom(sender) || !Object.hasOwn(VIDEO_PLATFORMS, message.provider)
    || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) return
  openPlatform(message, sender).then(respond, () => respond(false))
  return true
})

chrome.tabs.onUpdated.addListener((tab, change) => {
  if (change.url) void selectFromTab(tab, change.url).catch(() => {})
})

chrome.tabs.onRemoved.addListener(async (tab) => {
  const key = selectionKey(tab)
  const selection = (await storage.get(key))[key]
  if (!selection) return
  await storage.remove(key)
  await sendToRoom(selection, 'closed').catch(() => {})
})
