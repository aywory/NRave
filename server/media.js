import { DEMO_MEDIA, MAX_DURATION } from '../shared/playback.js'
import { MediaError, parseMediaLink } from '../shared/media-links.js'

export { MediaError, parseMediaLink }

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
    return { title: video.snippet.title?.slice(0, 160) || 'YouTube', duration }
  }
}

export async function selectMedia(input, lookupYoutube) {
  if (input?.demo === true) return { media: DEMO_MEDIA, position: 0 }
  const selection = parseMediaLink(input?.url)
  if (selection.media.provider === 'youtube') {
    Object.assign(selection.media, await lookupYoutube(selection.media.id))
  }
  return selection
}
