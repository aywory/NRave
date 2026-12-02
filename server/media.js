import { DEMO_MEDIA, MAX_DURATION } from '../shared/playback.js'
import { MediaError, parseMediaLink } from '../shared/media-links.js'

export { MediaError, parseMediaLink }

export function videoTitle(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 160).trimEnd() : ''
}

/** Look up titles on the providers' own endpoints. Playback does not depend on this lookup. */
export async function publicVideoTitle(media, request = fetch) {
  let endpoint
  if (media.provider === 'vk') {
    endpoint = new URL('https://api.vk.com/method/video.getOembed')
    endpoint.search = new URLSearchParams({ url: media.url, v: '5.199' }).toString()
  } else if (media.provider === 'rutube') {
    const access = new URL(media.url).searchParams.get('p')
    const path = access ? 'play/options' : 'video'
    endpoint = new URL(`/api/${path}/${media.id}/`, 'https://rutube.ru')
    if (access) endpoint.searchParams.set('p', access)
  } else return ''

  try {
    const response = await request(endpoint, { signal: AbortSignal.timeout(3000), redirect: 'error' })
    if (!response.ok) return ''
    const result = await response.json()
    return videoTitle(media.provider === 'vk' ? result?.response?.title : result?.title)
  } catch {
    return ''
  }
}

function youtubeDuration(value) {
  const match = typeof value === 'string' && value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/)
  if (!match) return null
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  return seconds > 0 && seconds <= MAX_DURATION ? seconds : null
}

export function youtubeMetadataLookup(apiKey, request = fetch) {
  return async (videoId) => {
    if (!apiKey?.trim()) {
      throw new MediaError('Для YouTube на сервере нужен ключ YouTube Data API. См. раздел YouTube в README.', 503)
    }
    const endpoint = new URL('https://www.googleapis.com/youtube/v3/videos')
    endpoint.search = new URLSearchParams({
      id: videoId,
      part: 'status,contentDetails,snippet',
      fields: 'items(id,status(embeddable,madeForKids),contentDetails(duration),snippet(title,liveBroadcastContent))',
    }).toString()
    let result
    try {
      const response = await request(endpoint, {
        headers: { 'X-Goog-Api-Key': apiKey.trim() },
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      })
      if (!response.ok) throw new Error('YouTube Data API request failed')
      result = await response.json()
    } catch {
      throw new MediaError('YouTube Data API недоступен. Проверьте ключ, квоту и соединение сервера.', 503)
    }
    const video = result.items?.find((item) => item.id === videoId)
    if (!video?.status?.embeddable) throw new MediaError('YouTube не разрешает встраивать этот ролик или он недоступен.')
    if (typeof video.status.madeForKids !== 'boolean') {
      throw new MediaError('YouTube пока не подтвердил статус ролика. Повторите попытку позже.', 503)
    }
    const duration = youtubeDuration(video.contentDetails?.duration)
    if (video.snippet?.liveBroadcastContent !== 'none' || !duration) {
      throw new MediaError('Для общего просмотра выберите записанный ролик с перемоткой.')
    }
    return { title: videoTitle(video.snippet.title) || 'YouTube', duration }
  }
}

export async function selectMedia(input, lookupYoutube, lookupTitle = publicVideoTitle) {
  if (input?.demo === true) return { media: DEMO_MEDIA, position: 0 }
  const selection = parseMediaLink(input?.url)
  if (selection.media.provider === 'youtube') {
    Object.assign(selection.media, await lookupYoutube(selection.media.id))
  } else if (selection.media.provider === 'vk' || selection.media.provider === 'rutube') {
    const title = await lookupTitle(selection.media)
    if (title) selection.media.title = title
  }
  return selection
}

export async function selectResumeMedia(input, lookupYoutube, lookupTitle = publicVideoTitle) {
  if (!input || !Object.hasOwn(input, 'resume')) return null
  const { url, position } = input.resume ?? {}
  if (!Number.isFinite(position) || position < 0 || position > MAX_DURATION) {
    throw new MediaError('Сохранённая позиция недоступна.')
  }
  const selection = await selectMedia({ url }, lookupYoutube, lookupTitle)
  if (selection.media.provider === 'rutube') {
    const embed = new URL(selection.media.embedUrl)
    embed.searchParams.set('t', String(position))
    selection.media.embedUrl = embed.href
  }
  return { media: selection.media, position }
}
