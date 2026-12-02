import { decodeHTMLStrict } from 'entities'
import { MediaError, parseMediaLink } from '../shared/media-links.js'
import { uploadedVideoTitle } from '../shared/uploads.js'

const VK_ENDPOINTS = ['https://vkvideo.ru/al_video.php', 'https://vk.com/al_video.php']
const VK_PLAYER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const VK_HEADERS = { 'User-Agent': VK_PLAYER_AGENT, 'Accept-Language': 'ru-RU,ru;q=0.9' }
const PLAYLIST_TYPE = 'application/vnd.apple.mpegurl'
const MAX_METADATA_BYTES = 2 * 1024 * 1024

const vkFileHost = (host) => ['.okcdn.ru', '.vkvideo.ru', '.vkuser.net', '.userapi.com'].some((domain) => host.endsWith(domain))
const rutubeStreamHost = (host) => host === 'bl.rutube.ru' || host.endsWith('.rtbcdn.ru')

function publicUrl(value, allowedHost, base) {
  if (typeof value !== 'string' || !value || value.length > 8192) return null
  try {
    const url = new URL(value, base)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && allowedHost(url.hostname) ? url : null
  } catch {
    return null
  }
}

function titleOf(value, fallback) {
  return typeof value === 'string' && value.trim() ? uploadedVideoTitle(value) : fallback
}

async function readText(response, encoding = 'utf-8') {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new MediaError('Источник не отдал данные о видео.', response.status === 404 ? 404 : 502)
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > MAX_METADATA_BYTES) throw new MediaError('Источник вернул слишком большой список видео.', 502)
    chunks.push(chunk)
  }
  return new TextDecoder(encoding).decode(Buffer.concat(chunks))
}

function sourceFetch(request, url, signal, options = {}) {
  return request(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
}

async function vkPlayer(media, endpoint, request, signal) {
  const response = await sourceFetch(request, endpoint, signal, {
    method: 'POST',
    headers: { ...VK_HEADERS, 'X-Requested-With': 'XMLHttpRequest', Referer: endpoint },
    body: new URLSearchParams({ act: 'show', al: '1', video: media.id }),
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  const charset = contentType.match(/;\s*charset\s*=\s*"?([^";\s]+)/i)?.[1] ?? ''
  const encoding = /^(?:windows-1251|(?:x-)?cp1251)$/i.test(charset) ? 'windows-1251' : 'utf-8'
  const { payload } = JSON.parse(await readText(response, encoding))
  const code = String(payload?.[0])
  const data = Array.isArray(payload?.[1]) ? payload[1].at(-1) : null
  const player = code === '0' ? data?.player?.params?.[0] : null
  if (code === '3' || (player && (Number(player.live) === 2 || player.has_drm || player.allow_download === false))) {
    throw new MediaError('Для скачивания выберите открытую запись VK Видео.', 403)
  }
  if (!player) throw new MediaError('VK Видео не предоставил данные об этом ролике.')
  const title = player.md_title ?? data?.mvData?.title
  return { title: titleOf(typeof title === 'string' ? decodeHTMLStrict(title) : null, media.title), player }
}

function vkProgressive(player, endpoint) {
  const choices = new Map()
  for (const [key, value] of Object.entries(player)) {
    const match = key.match(/^(url|cache)(\d{2,4})$/)
    const href = match && publicUrl(value, vkFileHost, endpoint)
    if (!href) continue
    const height = Number(match[2])
    if (height > 0 && (!choices.has(height) || match[1] === 'url')) choices.set(height, { height, href: href.href })
  }
  return [...choices.values()]
}

async function vkFiles(media, request, signal) {
  const fallbacks = new Map()
  let title = media.title
  let error
  for (const endpoint of VK_ENDPOINTS) {
    signal.throwIfAborted()
    try {
      const data = await vkPlayer(media, endpoint, request, signal)
      title = data.title
      const variants = vkProgressive(data.player, endpoint)
      if (variants.length) return { provider: 'vk', title, variants }
      for (const value of [data.player.hls, data.player.hls_fmp4]) {
        const url = publicUrl(value, vkFileHost, endpoint)
        if (url && !fallbacks.has(url.href)) fallbacks.set(url.href, { master: url, referer: endpoint })
      }
    } catch (failure) {
      if (failure instanceof MediaError && failure.status === 403) throw failure
      error = failure
    }
  }
  for (const { master, referer } of fallbacks.values()) {
    signal.throwIfAborted()
    try {
      const headers = { ...VK_HEADERS, Referer: referer }
      const variants = await inspectHls(master, vkFileHost, request, signal, headers)
      if (variants.length) return { provider: 'vk', title, variants: variants.map((variant) => ({ ...variant, referer })) }
    } catch (failure) {
      error = failure
    }
  }
  if (error instanceof MediaError) throw error
  throw new MediaError('VK Видео пока не предоставил доступные качества для этого ролика.')
}

function attributes(line) {
  const fields = line.slice(line.indexOf(':') + 1)
  return Object.fromEntries(Array.from(fields.matchAll(/(?:^|,)\s*([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g),
    ([, key, quoted, plain]) => [key, quoted ?? plain]))
}

function checkPlaylist(text) {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new MediaError('Источник не предоставил список частей видео.', 502)
  if (text.split(/\r?\n/).some((line) => /^\s*#EXT-X-(?:SESSION-)?KEY:/.test(line) && attributes(line).METHOD !== 'NONE')) {
    throw new MediaError('Этот поток защищён. Для скачивания выберите открытую запись.')
  }
}

function playlistVariants(text, master, allowHost) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const audioGroups = lines.filter((line) => line.startsWith('#EXT-X-MEDIA:') && attributes(line).TYPE === 'AUDIO')
  const found = new Map()
  let stream
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) stream = line
    else if (stream && !line.startsWith('#')) {
      const info = attributes(stream)
      const [, widthValue, heightValue] = info.RESOLUTION?.match(/^(\d{1,5})x(\d{1,5})$/) ?? []
      const width = Number(widthValue)
      const height = Number(heightValue)
      const source = publicUrl(line, allowHost, master)
      if (source && width > 0 && height > 0 && !found.has(height)) {
        const audio = info.AUDIO ? audioGroups.filter((tag) => attributes(tag)['GROUP-ID'] === info.AUDIO) : []
        const manifest = audio.length ? ['#EXTM3U', ...audio, stream, source.href, ''].join('\n') : null
        found.set(height, { width, height, source: manifest ? master.href : source.href, manifest })
      }
      stream = undefined
    }
  }
  if (!found.size && lines.includes('#EXT-X-ENDLIST') && lines.some((line) => line.startsWith('#EXTINF:'))) {
    return [{ width: null, height: null, source: master.href, manifest: null }]
  }
  return [...found.values()]
}

async function inspectHls(master, allowHost, request, signal, headers) {
  const playlist = await readText(await sourceFetch(request, master, signal, { headers }))
  checkPlaylist(playlist)
  return playlistVariants(playlist, master, allowHost)
}

async function rutubeFiles(media, request, signal) {
  if (new URL(media.url).searchParams.has('p')) throw new MediaError('Выберите открытый ролик RUTUBE.')
  const endpoint = new URL(`/api/play/options/${media.id}/?format=json`, 'https://rutube.ru')
  const options = JSON.parse(await readText(await sourceFetch(request, endpoint, signal)))
  if (options.is_hidden || options.is_livestream || options.is_live || options.has_drm || options.allow_download === false) {
    throw new MediaError('Для скачивания выберите открытую запись RUTUBE.')
  }
  const master = publicUrl(options.video_balancer?.m3u8, rutubeStreamHost)
  if (!master) throw new MediaError('Для этого ролика RUTUBE не предоставил поток для скачивания.')
  const variants = await inspectHls(master, rutubeStreamHost, request, signal)
  if (!variants.length) throw new MediaError('В потоке RUTUBE не найдено доступных качеств.')
  return { provider: 'rutube', title: titleOf(options.title, media.title), variants }
}

export async function inspectProviderDownload(value, request, signal) {
  const { media } = parseMediaLink(value)
  const info = media.provider === 'vk' ? await vkFiles(media, request, signal)
    : media.provider === 'rutube' ? await rutubeFiles(media, request, signal) : null
  if (!info) throw new MediaError('Вставьте ссылку на открытый ролик VK Видео или RUTUBE.')
  info.variants.sort((first, second) => (second.height ?? 0) - (first.height ?? 0))
  return info
}

export async function muxProviderStream(provider, variant, request, stream, signal) {
  const { AppendOnlyStreamTarget, Conversion, HLS_FORMATS, Input, Mp4OutputFormat, Output, UrlSource } = await import('mediabunny')
  signal.throwIfAborted()
  const allowHost = provider === 'vk' ? vkFileHost : rutubeStreamHost
  const input = new Input({
    formats: HLS_FORMATS,
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
    source: new UrlSource(variant.source, {
      maxCacheSize: 4 * 1024 * 1024,
      getRetryDelay: () => null,
      async fetchFn(resource, init) {
        const value = resource instanceof Request ? resource.url : String(resource)
        const url = publicUrl(value, allowHost)
        if (!url) throw new MediaError('Источник вернул неизвестный адрес потока.', 502)
        if (url.href === variant.source && variant.manifest) {
          return new Response(variant.manifest, { headers: { 'Content-Type': PLAYLIST_TYPE } })
        }
        const headers = new Headers(init?.headers)
        if (provider === 'vk') {
          for (const [name, value] of Object.entries(VK_HEADERS)) headers.set(name, value)
          headers.set('Referer', variant.referer)
        }
        const playlist = url.href === variant.source || /\.m3u8(?:\/|$)/i.test(url.pathname)
        if (playlist) headers.delete('Range')
        const network = init?.signal ? AbortSignal.any([signal, init.signal]) : signal
        const response = await sourceFetch(request, url, network, { ...init, headers })
        if (!playlist && !response.headers.get('Content-Type')?.toLowerCase().includes('mpegurl')) return response
        const content = await readText(response)
        checkPlaylist(content)
        if (!content.includes('#EXT-X-ENDLIST')) throw new MediaError('Для скачивания выберите завершённую запись.')
        return new Response(content, { headers: { 'Content-Type': PLAYLIST_TYPE } })
      },
    }),
  })
  let conversion
  const cancel = () => {
    input.dispose()
    void conversion?.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()])
    if (!video || await video.isLive()) throw new MediaError('Для скачивания выберите завершённую запись.')
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target: new AppendOnlyStreamTarget(stream) })
    conversion = await Conversion.init({ input, output, tracks: 'primary' })
    if (!conversion.isValid || !conversion.utilizedTracks.includes(video) || (audio && !conversion.utilizedTracks.includes(audio))) {
      throw new MediaError('Выбранный поток не удалось собрать в MP4. Попробуйте другое качество.')
    }
    signal.throwIfAborted()
    await conversion.execute()
  } finally {
    signal.removeEventListener('abort', cancel)
    input.dispose()
  }
}
