import { MAX_DURATION } from './playback.js'

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'])
const VK_HOSTS = new Set(['vk.com', 'www.vk.com', 'm.vk.com', 'vk.ru', 'www.vk.ru', 'm.vk.ru', 'vkvideo.ru', 'www.vkvideo.ru', 'm.vkvideo.ru'])
const RUTUBE_HOSTS = new Set(['rutube.ru', 'www.rutube.ru', 'm.rutube.ru'])

export class MediaError extends Error {
  constructor(message, status = 422) {
    super(message)
    this.status = status
  }
}

function timecode(input) {
  if (!input) return 0
  if (/^\d+(?:\.\d+)?s?$/.test(input)) return Math.min(MAX_DURATION, Number.parseFloat(input))
  const match = input.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i)
  if (!match) return 0
  return Math.min(MAX_DURATION, Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0))
}

function youtubeLink(url) {
  const segments = url.pathname.split('/').filter(Boolean)
  const video = url.hostname === 'youtu.be' && segments.length === 1 ? segments[0]
    : url.pathname === '/watch' ? url.searchParams.get('v')
    : segments.length === 2 && ['embed', 'shorts', 'live'].includes(segments[0]) ? segments[1] : null
  if (!video || !/^[A-Za-z0-9_-]{11}$/.test(video)) throw new MediaError('Вставьте ссылку на один ролик YouTube.')
  const timestamp = url.searchParams.get('t') ?? url.searchParams.get('start') ?? new URLSearchParams(url.hash.slice(1)).get('t')
  return {
    media: { provider: 'youtube', id: video, url: `https://www.youtube.com/watch?v=${video}`, title: 'YouTube', duration: null },
    position: timecode(timestamp),
  }
}

function vkLink(url) {
  if (url.search.includes('&amp;')) url.search = url.search.replaceAll('&amp;', '&')
  const embedded = /^\/video_e(?:xt|mbed)\.php$/.test(url.pathname)
  const match = url.pathname.match(/^\/video(-?\d{1,15})_(\d{1,15})\/?$/)
    ?? url.searchParams.get('z')?.match(/^video(-?\d{1,15})_(\d{1,15})(?:\/|$)/)
  const owner = embedded ? url.searchParams.get('oid') : match?.[1]
  const video = embedded ? url.searchParams.get('id') : match?.[2]
  if (!owner || !video || !/^-?\d{1,15}$/.test(owner) || !/^\d{1,15}$/.test(video)) {
    throw new MediaError('Вставьте ссылку на ролик VK Видео или адрес из кода для встраивания.')
  }
  const origin = embedded ? url.origin : 'https://vkvideo.ru'
  const embed = new URL(embedded ? url.pathname : '/video_ext.php', origin)
  embed.searchParams.set('oid', owner)
  embed.searchParams.set('id', video)
  const hash = url.searchParams.get('hash')
  if (hash && /^[A-Za-z0-9_-]{1,128}$/.test(hash)) embed.searchParams.set('hash', hash)
  const quality = url.searchParams.get('hd')
  if (quality && /^[1-4]$/.test(quality)) embed.searchParams.set('hd', quality)
  embed.searchParams.set('js_api', '1')
  return {
    media: {
      provider: 'vk', id: `${owner}_${video}`, url: `https://vkvideo.ru/video${owner}_${video}`,
      embedUrl: embed.href, title: 'VK Видео', duration: null,
    },
    position: timecode(url.searchParams.get('t')),
  }
}

function rutubeLink(url) {
  const match = url.pathname.match(/^\/(video(?:\/private)?|shorts|play\/embed)\/([a-f0-9]{32})\/?$/i)
  if (!match) throw new MediaError('Вставьте ссылку на один ролик RUTUBE или адрес его встроенного плеера.')

  const kind = match[1].toLowerCase()
  const id = match[2].toLowerCase()
  if (url.search.includes('&amp;')) url.search = url.search.replaceAll('&amp;', '&')
  const access = url.searchParams.get('p')
  if ((kind === 'video/private' || access !== null) && !/^[A-Za-z0-9_-]{1,128}$/.test(access ?? '')) {
    throw new MediaError('Для этого ролика RUTUBE нужна полная ссылка из меню «Поделиться».')
  }
  const pagePath = access ? 'video/private' : kind === 'shorts' ? 'shorts' : 'video'
  const page = new URL(`/${pagePath}/${id}/`, 'https://rutube.ru')
  const embed = new URL(`/play/embed/${id}${access ? '/' : ''}`, page.origin)
  if (access) {
    page.searchParams.set('p', access)
    embed.searchParams.set('p', access)
  }
  const position = timecode(url.searchParams.get('t'))
  if (position) embed.searchParams.set('t', String(position))
  return { media: { provider: 'rutube', id, url: page.href, embedUrl: embed.href, title: 'RUTUBE', duration: null }, position }
}

/** @param {unknown} value @returns {{media: import('./playback.js').MediaSource, position: number}} */
export function parseMediaLink(value) {
  let url
  try {
    if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid length')
    url = new URL(value.trim())
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid URL')
  } catch {
    throw new MediaError('Вставьте действительную HTTPS-ссылку на видео.')
  }
  if (!url.port && YOUTUBE_HOSTS.has(url.hostname)) return youtubeLink(url)
  if (!url.port && VK_HOSTS.has(url.hostname)) return vkLink(url)
  if (!url.port && RUTUBE_HOSTS.has(url.hostname)) return rutubeLink(url)
  const extension = url.pathname.match(/\.(mp4|webm)$/i)?.[1]?.toLowerCase()
  if (!extension) throw new MediaError('Подойдут YouTube, VK Видео, RUTUBE и прямые ссылки на файлы MP4 или WebM.')
  const timestamp = new URLSearchParams(url.hash.slice(1)).get('t')
  url.hash = ''
  return { media: { provider: 'file', url: url.href, title: `${extension.toUpperCase()} · ${url.hostname}`, duration: null }, position: timecode(timestamp) }
}
