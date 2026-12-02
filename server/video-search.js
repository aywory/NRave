import { decodeHTML } from 'entities'
import { MediaError } from '../shared/media-links.js'
import { VIDEO_SEARCH_QUERY_LIMIT } from '../shared/video-search.js'

const RESULT_LIMIT = 12
const CACHE_LIMIT = 64
const CACHE_TTL = 120_000

function thumbnail(value, hosts) {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.includes(url.hostname) ? url.href : ''
  } catch {
    return ''
  }
}

async function searchData(endpoint, request, label, headers) {
  try {
    const response = await request(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
    const data = await response.json()
    const reason = data?.error?.errors?.[0]?.reason
    if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
      throw new MediaError('Дневной лимит поиска YouTube исчерпан. Откройте ролик по ссылке.', 429)
    }
    const results = label === 'YouTube' ? data?.items : data?.results
    if (!response.ok || !Array.isArray(results)) throw new Error('Invalid search response')
    return results
  } catch (error) {
    if (error instanceof MediaError) throw error
    throw new MediaError(`Поиск ${label} временно недоступен. Повторите попытку или откройте ролик по ссылке.`, 503)
  }
}

/** @returns {Promise<import('../shared/video-search.js').VideoSearchResult[]>} */
async function searchYouTube(query, apiKey, request) {
  const endpoint = new URL('https://www.googleapis.com/youtube/v3/search')
  endpoint.search = new URLSearchParams({
    part: 'snippet', type: 'video', q: query, maxResults: String(RESULT_LIMIT),
    videoEmbeddable: 'true', videoSyndicated: 'true',
    fields: 'items(id/videoId,snippet(title,channelTitle,liveBroadcastContent,thumbnails(medium,default)))',
  }).toString()
  const results = await searchData(endpoint, request, 'YouTube', { 'X-Goog-Api-Key': apiKey })
  return results.flatMap((item) => {
    const id = item?.id?.videoId
    const snippet = item?.snippet
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)
      || typeof snippet?.title !== 'string' || snippet.liveBroadcastContent !== 'none') return []
    return [{
      url: `https://www.youtube.com/watch?v=${id}`,
      title: decodeHTML(snippet.title),
      thumbnail: thumbnail(snippet.thumbnails?.medium?.url ?? snippet.thumbnails?.default?.url, ['i.ytimg.com', 'img.youtube.com']),
      channel: typeof snippet.channelTitle === 'string' ? decodeHTML(snippet.channelTitle) : '',
    }]
  }).slice(0, RESULT_LIMIT)
}

/** @returns {Promise<import('../shared/video-search.js').VideoSearchResult[]>} */
async function searchRutube(query, request) {
  const endpoint = new URL('https://rutube.ru/api/search/video/')
  endpoint.search = new URLSearchParams({ query, page: '1', limit: String(RESULT_LIMIT) }).toString()
  const results = await searchData(endpoint, request, 'RUTUBE', {
    Accept: 'application/json',
    'Accept-Language': 'ru-RU,ru;q=0.9',
  })
  const videos = results.flatMap((item) => {
    const video = item?.object ?? item
    if (typeof video?.id !== 'string' || !/^[a-f0-9]{32}$/.test(video.id) || typeof video.title !== 'string'
      || video.is_livestream || video.is_hidden || video.is_deleted || video.is_paid || video.is_audio) return []
    return [{
      url: `https://rutube.ru/video/${video.id}/`,
      title: video.title,
      thumbnail: thumbnail(video.thumbnail_url, ['pic.rtbcdn.ru', 'pic.rutube.ru', 'rutube.ru']),
      channel: typeof video.author?.name === 'string' ? video.author.name : '',
    }]
  }).slice(0, RESULT_LIMIT)
  if (results.length && !videos.length) throw new MediaError('В выдаче RUTUBE нет записанных роликов для комнаты.', 422)
  return videos
}

export function createVideoSearch({ youtubeRequest = fetch, rutubeRequest = fetch } = {}) {
  const cache = new Map()
  return async (input, youtubeApiKey) => {
    const provider = input?.provider
    if (provider !== 'youtube' && provider !== 'rutube') throw new MediaError('Выберите YouTube или RUTUBE.')
    const query = typeof input.query === 'string' ? input.query.trim().replace(/\s+/g, ' ') : ''
    if (query.length < 2 || query.length > VIDEO_SEARCH_QUERY_LIMIT) {
      throw new MediaError(`Введите название от 2 до ${VIDEO_SEARCH_QUERY_LIMIT} символов.`)
    }
    const key = youtubeApiKey?.trim()
    if (provider === 'youtube' && !key) throw new MediaError('Для поиска YouTube нужен ключ YouTube Data API.', 503)
    const cacheKey = `${provider}:${query}`
    const now = Date.now()
    const cached = cache.get(cacheKey)
    if (cached?.expiresAt > now) return cached.results
    cache.delete(cacheKey)
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
    const results = provider === 'youtube' ? searchYouTube(query, key, youtubeRequest) : searchRutube(query, rutubeRequest)
    const entry = { results, expiresAt: now + CACHE_TTL }
    cache.set(cacheKey, entry)
    try {
      return await results
    } catch (error) {
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey)
      throw error
    }
  }
}
