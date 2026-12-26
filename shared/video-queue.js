export const VIDEO_QUEUE_LIMIT = 20

/** @typedef {{id: string, media: import('./playback.js').MediaSource, position: number}} QueuedVideo */
/** @typedef {{revision: number, items: QueuedVideo[]}} VideoQueue */
/** @typedef {{url: string, title: string, position: number}} SavedQueuedVideo */

/** @param {import('./playback.js').MediaSource} media */
export function needsYoutubeMetadata(media) {
  return media.provider === 'youtube' && media.duration == null
}

/** @param {QueuedVideo[]} items @returns {SavedQueuedVideo[]} */
export function saveableQueue(items) {
  return items.filter(({ media }) => !media.url.startsWith('/')).map(({ media, position }) => ({
    url: media.provider === 'vk' ? media.embedUrl ?? media.url : media.url,
    title: media.title,
    position,
  }))
}
